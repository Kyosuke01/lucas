//! Téléchargement d'un modèle : pause, reprise ou arrêt. Il continue même si la
//! page est fermée ou rechargée ; la page le retrouve par `GET /api/models/pulls`.
//! Ollama garde les fichiers partiels sans offrir de les effacer : LUCAS les
//! supprime à l'arrêt, sauf ceux qu'utilise un modèle installé. Il répare aussi un
//! jeu de partiels auquel il manque des morceaux, qu'Ollama ne sait pas reprendre.

use crate::{
    App,
    names::canonical,
    ollama::{Failure, Target, busy, send},
};
use axum::{
    Json,
    body::{Body, Bytes},
    extract::State,
    http::{StatusCode, header},
    response::{IntoResponse, Response},
};
use futures_util::{StreamExt, stream};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::Duration,
};
use tokio::sync::{mpsc, oneshot};

/// Âge minimal d'un partiel avant qu'on le croie abandonné : un téléchargement en cours l'écrit sans cesse.
pub const SWEEP_AGE: Duration = Duration::from_secs(600);

/// Ollama peut encore écrire un instant après la coupure : deux passages.
const SETTLE: [Duration; 2] = [Duration::from_millis(500), Duration::from_millis(1500)];

/// Ce qui met fin au téléchargement.
enum Ending {
    /// Arrêt : efface les fichiers en annonçant sa progression sur ce canal.
    Stop(mpsc::UnboundedSender<Value>),
    /// Pause : les fichiers restent pour la reprise.
    Pause,
}

type Digests = Arc<Mutex<HashSet<String>>>;
type Progress = Arc<Mutex<Value>>;

struct Running {
    /// Pris par la première demande (pause ou arrêt). `None` : en pause.
    halt: Option<oneshot::Sender<Ending>>,
    /// Fichiers annoncés par Ollama pour ce téléchargement.
    digests: Digests,
    /// Dernière ligne reçue d'Ollama, pour la retrouver après un rechargement.
    progress: Progress,
}

/// Téléchargements connus, par nom de modèle (une pause garde l'entrée), et la
/// porte tenue pendant un nettoyage : Ollama ne doit pas reprendre des fichiers
/// que LUCAS est en train d'effacer.
#[derive(Clone, Default)]
pub struct Pulls(
    Arc<Mutex<HashMap<String, Running>>>,
    Arc<tokio::sync::Mutex<()>>,
);

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn unknown() -> Failure {
    let message = "Aucun téléchargement en cours pour ce modèle.";
    Failure(StatusCode::NOT_FOUND, message.into())
}

/// Empreinte bien formée : elle sert à composer un nom de fichier.
fn valid_digest(digest: &str) -> bool {
    digest
        .strip_prefix("sha256:")
        .is_some_and(|hex| hex.len() == 64 && hex.chars().all(|c| c.is_ascii_hexdigit()))
}

/// Retient l'empreinte annoncée et la dernière ligne reçue.
fn record(value: Value, digests: &Digests, progress: &Progress) {
    if value.is_null() {
        return;
    }
    if let Some(digest) = value["digest"].as_str().filter(|d| valid_digest(d)) {
        lock(digests).insert(digest.to_string());
    }
    *lock(progress) = value;
}

/// Blob (`sha256-…`) auquel Ollama dit qu'il manque des morceaux. Il numérote ceux
/// qu'il trouve de 0 à n-1 et échoue en effaçant un numéro qui n'existe pas : sans
/// réparation, chaque nouvel essai échouerait de même.
fn broken_blob(line: &Value) -> Option<String> {
    let error = line["error"].as_str()?;
    if !error.contains("-partial-") || !error.contains("no such file or directory") {
        return None;
    }
    let start = error.find("sha256-")?;
    let blob = error.get(start..start + "sha256-".len() + 64)?;
    valid_digest(&blob.replacen('-', ":", 1)).then(|| blob.to_string())
}

/// Efface les partiels de `blob` s'il lui manque des morceaux. Un jeu numéroté sans
/// trou depuis 0 est peut-être déjà celui d'un nouvel essai : il reste.
fn repair(models: &Path, blob: &str) -> std::io::Result<()> {
    let Some(files) = partial_sets(models)?.remove(blob) else {
        return Ok(());
    };
    let prefix = format!("{blob}-partial-");
    let mut parts: Vec<usize> = files
        .iter()
        .filter_map(|file| {
            let name = file.file_name()?.to_str()?;
            name.strip_prefix(&prefix)?.parse().ok()
        })
        .collect();
    parts.sort_unstable();
    if !parts.is_empty() && parts.iter().enumerate().all(|(index, &part)| index == part) {
        return Ok(());
    }
    for file in files {
        match std::fs::remove_file(file) {
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => return Err(error),
            _ => {}
        }
    }
    Ok(())
}

/// Exécute un travail sur le disque hors des tâches asynchrones.
async fn off_thread<T: Send + 'static>(
    work: impl FnOnce() -> std::io::Result<T> + Send + 'static,
) -> std::io::Result<T> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(std::io::Error::other)?
}

/// Texte de ce que citent les modèles installés : un fichier cité leur sert. Ollama
/// range les manifestes dans `manifests` et `manifests-v2`.
fn cited(models: &Path) -> std::io::Result<String> {
    let mut text = String::new();
    for folder in ["manifests", "manifests-v2"] {
        manifests(&models.join(folder), &mut text)?;
    }
    Ok(text)
}

fn manifests(directory: &Path, text: &mut String) -> std::io::Result<()> {
    let entries = match std::fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    for entry in entries {
        let path = entry?.path();
        // Un manifeste peut être un lien vers un blob : ce blob sert aussi.
        if let Ok(target) = std::fs::read_link(&path)
            && let Some(name) = target.file_name()
        {
            text.push_str(&name.to_string_lossy().replacen('-', ":", 1));
            text.push('\n');
        }
        if path.is_dir() {
            manifests(&path, text)?;
            continue;
        }
        match std::fs::read_to_string(&path) {
            Ok(content) => text.push_str(&content),
            // Lien cassé : rien à lire.
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
    }
    Ok(())
}

/// Fichiers partiels rangés par blob : `-partial` et ses morceaux `-partial-N`.
fn partial_sets(models: &Path) -> std::io::Result<HashMap<String, Vec<PathBuf>>> {
    let mut sets: HashMap<String, Vec<PathBuf>> = HashMap::new();
    let entries = match std::fs::read_dir(models.join("blobs")) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(sets),
        Err(error) => return Err(error),
    };
    for entry in entries {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if let Some((blob, _)) = name.split_once("-partial") {
            sets.entry(blob.to_string()).or_default().push(entry.path());
        }
    }
    Ok(sets)
}

/// Fichiers à effacer pour ces empreintes : ceux qu'aucun modèle installé n'utilise.
/// Un fichier de modèle installé n'est jamais retenu, même partagé.
fn plan(models: &Path, digests: &HashSet<String>) -> std::io::Result<Vec<PathBuf>> {
    let used = cited(models)?;
    let unused: Vec<String> = digests
        .iter()
        .filter(|digest| !used.contains(digest.as_str()))
        .map(|digest| digest.replace(':', "-"))
        .collect();
    let mut found = Vec::new();
    for entry in std::fs::read_dir(models.join("blobs"))? {
        let entry = entry?;
        let name = entry.file_name();
        let name = name.to_string_lossy();
        // Le fichier entier, `-partial` et ses morceaux `-partial-N`.
        let ours = unused.iter().any(|blob| {
            name.strip_prefix(blob.as_str())
                .is_some_and(|rest| rest.is_empty() || rest.starts_with("-partial"))
        });
        if ours {
            found.push(entry.path());
        }
    }
    Ok(found)
}

/// Porte des nettoyages : aucun téléchargement n'y commence pendant qu'on efface.
pub async fn gate(app: &App) -> tokio::sync::MutexGuard<'_, ()> {
    app.pulls.1.lock().await
}

/// Empreintes que tiennent les téléchargements en cours ou en pause.
pub fn claimed(app: &App) -> HashSet<String> {
    let mut digests = HashSet::new();
    for running in lock(&app.pulls.0).values() {
        digests.extend(lock(&running.digests).iter().cloned());
    }
    digests
}

/// Efface les fichiers partiels que plus aucun modèle ni téléchargement ne tient, et
/// qui n'ont pas bougé depuis `min_age`. Ceux d'un même blob partent ensemble ou
/// restent ensemble : Ollama ne sait pas reprendre un jeu incomplet. Renvoie leur nombre.
pub fn sweep_partials(
    models: &Path,
    claimed: &HashSet<String>,
    min_age: Duration,
) -> std::io::Result<usize> {
    let used = cited(models)?;
    let mut removed = 0;
    for (blob, files) in partial_sets(models)? {
        let digest = blob.replacen('-', ":", 1);
        if used.contains(&digest) || claimed.contains(&digest) {
            continue;
        }
        // Un seul fichier récent suffit à garder tout le jeu.
        let mut recent = false;
        for file in &files {
            let modified = std::fs::metadata(file)?.modified()?;
            recent |= modified.elapsed().unwrap_or_default() < min_age;
        }
        if recent {
            continue;
        }
        for file in files {
            std::fs::remove_file(file)?;
            removed += 1;
        }
    }
    Ok(removed)
}

/// Efface les fichiers d'un téléchargement arrêté, sans toucher à ceux des autres,
/// et annonce `done`/`total` à chaque fichier. Répète une fois : Ollama peut encore
/// écrire un instant après la coupure.
async fn clean(
    app: &App,
    name: &str,
    digests: &Digests,
    tx: &mpsc::UnboundedSender<Value>,
) -> bool {
    let Some(models) = &app.config.ollama_models else {
        return false;
    };
    let _gate = app.pulls.1.lock().await;
    let (mut removed, mut done, mut total) = (true, 0, 0);
    for pause in SETTLE {
        tokio::time::sleep(pause).await;
        let mut targets = lock(digests).clone();
        // Un autre téléchargement peut avoir besoin des mêmes fichiers.
        for (other, running) in lock(&app.pulls.0).iter() {
            if other != name {
                for digest in lock(&running.digests).iter() {
                    targets.remove(digest);
                }
            }
        }
        let folder = models.clone();
        let found = match off_thread(move || plan(&folder, &targets)).await {
            Ok(found) => found,
            Err(error) => {
                eprintln!("Fichiers partiels non supprimés : {error}");
                removed = false;
                continue;
            }
        };
        total += found.len();
        for path in found {
            match tokio::fs::remove_file(&path).await {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => {
                    eprintln!("Fichier non supprimé : {error}");
                    removed = false;
                }
            }
            done += 1;
            let _ = tx.send(json!({ "status": "suppression", "done": done, "total": total }));
        }
    }
    removed
}

type Lines = mpsc::UnboundedSender<Result<Bytes, reqwest::Error>>;
type Ready = oneshot::Sender<Result<(), Failure>>;

/// Ce qu'il faut pour demander un téléchargement à Ollama et en relayer les lignes.
struct Relay {
    http: reqwest::Client,
    url: String,
    target: Target,
    /// Dossier des modèles, pour réparer un fichier partiel incomplet.
    models: Option<PathBuf>,
    digests: Digests,
    progress: Progress,
    lines: Lines,
}

impl Relay {
    /// Relaie le téléchargement jusqu'au bout. `ready` dit si Ollama l'accepte.
    async fn run(self, ready: Ready) {
        let mut ready = Some(ready);
        // Blobs déjà réparés : un seul nouvel essai pour chacun.
        let mut repaired = HashSet::new();
        loop {
            let response = match send(self.http.post(&self.url).json(&self.target)).await {
                Ok(response) => response,
                Err(failure) => return self.refuse(ready.take(), failure),
            };
            if let Some(ready) = ready.take() {
                let _ = ready.send(Ok(()));
            }
            if !self.forward(response, &mut repaired).await {
                return;
            }
        }
    }

    fn refuse(&self, ready: Option<Ready>, failure: Failure) {
        match ready {
            Some(ready) => {
                let _ = ready.send(Err(failure));
            }
            // La page lit déjà : l'échec arrive dans son flux.
            None => {
                let line = format!("{}\n", json!({ "error": failure.1 }));
                let _ = self.lines.send(Ok(line.into()));
            }
        }
    }

    /// Relaie une réponse d'Ollama. Vrai : un fichier a été réparé, la demande est à refaire.
    async fn forward(&self, response: reqwest::Response, repaired: &mut HashSet<String>) -> bool {
        let mut chunks = response.bytes_stream();
        let mut pending = Vec::new();
        while let Some(chunk) = chunks.next().await {
            let bytes = match chunk {
                Ok(bytes) => bytes,
                Err(error) => {
                    let _ = self.lines.send(Err(error));
                    continue;
                }
            };
            pending.extend_from_slice(&bytes);
            // Les lignes entières de ce morceau partent d'un bloc.
            let mut whole = Vec::new();
            while let Some(end) = pending.iter().position(|&b| b == b'\n') {
                let line: Vec<u8> = pending.drain(..=end).collect();
                let value: Value = serde_json::from_slice(&line).unwrap_or_default();
                // La page ne voit pas l'erreur : le téléchargement reprend.
                if self.mend(&value, repaired).await {
                    return true;
                }
                record(value, &self.digests, &self.progress);
                whole.extend(line);
            }
            // Une page fermée n'arrête rien : le téléchargement va jusqu'au bout.
            if !whole.is_empty() {
                let _ = self.lines.send(Ok(whole.into()));
            }
        }
        // Dernière ligne sans retour à la ligne.
        if !pending.is_empty() {
            let _ = self.lines.send(Ok(pending.into()));
        }
        false
    }

    /// Répare le fichier que cette ligne dit incomplet. Vrai si la réparation a eu lieu.
    async fn mend(&self, line: &Value, repaired: &mut HashSet<String>) -> bool {
        let (Some(blob), Some(folder)) = (broken_blob(line), self.models.clone()) else {
            return false;
        };
        if !repaired.insert(blob.clone()) {
            return false;
        }
        let done = off_thread(move || repair(&folder, &blob)).await;
        if let Err(error) = &done {
            eprintln!("Partiels non réparés : {error}");
        }
        done.is_ok()
    }
}

pub async fn start(
    State(app): State<App>,
    Json(target): Json<Target>,
) -> Result<Response, Failure> {
    let held = app.busy.reserve(&[&target.model]).ok_or_else(busy)?;
    // Attendre la fin d'un nettoyage : Ollama reprendrait sinon des fichiers effacés.
    drop(app.pulls.1.lock().await);
    let name = canonical(&target.model);
    let (halt, mut halted) = oneshot::channel::<Ending>();
    let digests = Digests::default();
    let progress = Progress::default();
    let running = Running {
        halt: Some(halt),
        digests: digests.clone(),
        progress: progress.clone(),
    };
    lock(&app.pulls.0).insert(name.clone(), running);

    let (ready, started) = oneshot::channel::<Result<(), Failure>>();
    let (lines, received) = mpsc::unbounded_channel::<Result<Bytes, reqwest::Error>>();
    let relay = Relay {
        http: app.http.clone(),
        url: format!("{}/api/pull", app.config.ollama_url),
        target,
        models: app.config.ollama_models.clone(),
        digests: digests.clone(),
        progress,
        lines,
    };
    // Une tâche à part : elle continue même si la page s'en va.
    tokio::spawn(async move {
        // Abandonner le relais coupe la liaison : Ollama cesse alors de télécharger.
        let ending = tokio::select! {
            Ok(ending) = &mut halted => Some(ending),
            () = relay.run(ready) => None,
        };
        match ending {
            Some(Ending::Stop(tx)) => {
                lock(&app.pulls.0).remove(&name);
                let removed = clean(&app, &name, &digests, &tx).await;
                let _ = tx.send(json!({ "removed": removed }));
            }
            // La pause garde l'entrée : un arrêt ensuite efface ses fichiers.
            Some(Ending::Pause) => {}
            None => {
                lock(&app.pulls.0).remove(&name);
            }
        }
        drop(held);
    });

    // Sans nouvelle : arrêté avant même la réponse d'Ollama, le flux sera vide.
    if let Ok(result) = started.await {
        result?;
    }
    let body = stream::unfold(received, |mut received| async {
        received.recv().await.map(|chunk| (chunk, received))
    });
    Ok((
        [(header::CONTENT_TYPE, "application/x-ndjson")],
        Body::from_stream(body),
    )
        .into_response())
}

/// Un téléchargement de ce modèle est-il en cours ou en pause ?
pub fn pending(app: &App, model: &str) -> bool {
    lock(&app.pulls.0).contains_key(&canonical(model))
}

/// Les téléchargements en cours ou en pause, pour les retrouver après un rechargement.
pub async fn list(State(app): State<App>) -> Json<Value> {
    let pulls: Vec<Value> = lock(&app.pulls.0)
        .iter()
        .map(|(model, running)| {
            json!({
                "model": model,
                "paused": running.halt.is_none(),
                "progress": *lock(&running.progress),
            })
        })
        .collect();
    Json(json!({ "pulls": pulls }))
}

/// Met en pause : le téléchargement s'arrête, ses fichiers partiels restent.
pub async fn pause(
    State(app): State<App>,
    Json(target): Json<Target>,
) -> Result<StatusCode, Failure> {
    let halt = lock(&app.pulls.0)
        .get_mut(&canonical(&target.model))
        .and_then(|running| running.halt.take())
        .ok_or_else(unknown)?;
    halt.send(Ending::Pause).map_err(|_| unknown())?;
    Ok(StatusCode::NO_CONTENT)
}

/// Ce que l'arrêt doit faire, décidé sous verrou et exécuté sans lui.
enum Action {
    Halt(oneshot::Sender<Ending>),
    Clean(Digests),
}

/// Réponse en flux : une ligne de progression par fichier, puis `{"removed": bool}`.
fn progress_stream(rx: mpsc::UnboundedReceiver<Value>) -> Response {
    let body = stream::unfold(rx, |mut rx| async {
        let value = rx.recv().await?;
        let line = Bytes::from(format!("{value}\n"));
        Some((Ok::<_, std::convert::Infallible>(line), rx))
    });
    (
        [(header::CONTENT_TYPE, "application/x-ndjson")],
        Body::from_stream(body),
    )
        .into_response()
}

/// Arrête un téléchargement, en cours ou en pause, et efface ses fichiers. La
/// réponse annonce l'avancement de la suppression.
pub async fn cancel(
    State(app): State<App>,
    Json(target): Json<Target>,
) -> Result<Response, Failure> {
    let name = canonical(&target.model);
    let action = {
        let mut pulls = lock(&app.pulls.0);
        let running = pulls.get_mut(&name).ok_or_else(unknown)?;
        match running.halt.take() {
            Some(halt) => Action::Halt(halt),
            // En pause : rien ne télécharge, on efface ce qui reste.
            None => {
                let digests = running.digests.clone();
                pulls.remove(&name);
                Action::Clean(digests)
            }
        }
    };
    let (tx, rx) = mpsc::unbounded_channel::<Value>();
    match action {
        // La tâche du téléchargement efface et termine ce flux.
        Action::Halt(halt) => halt.send(Ending::Stop(tx)).map_err(|_| unknown())?,
        Action::Clean(digests) => {
            let app = app.clone();
            tokio::spawn(async move {
                let removed = clean(&app, &name, &digests, &tx).await;
                let _ = tx.send(json!({ "removed": removed }));
            });
        }
    }
    Ok(progress_stream(rx))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("lucas-pull-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("blobs")).unwrap();
        dir
    }

    fn blob(c: char) -> String {
        format!("sha256-{}", c.to_string().repeat(64))
    }

    /// Écrit (ou réécrit, donc rajeunit) un fichier de `blobs`.
    fn write(models: &Path, name: &str) -> PathBuf {
        let path = models.join("blobs").join(name);
        std::fs::write(&path, "x").unwrap();
        path
    }

    fn set(models: &Path, blob: &str, parts: &[usize]) -> Vec<PathBuf> {
        let mut files = vec![write(models, &format!("{blob}-partial"))];
        files.extend(
            parts
                .iter()
                .map(|n| write(models, &format!("{blob}-partial-{n}"))),
        );
        files
    }

    fn age(file: &Path) {
        let then = std::time::SystemTime::now() - Duration::from_secs(3600);
        let options = std::fs::File::options().write(true).open(file).unwrap();
        options.set_modified(then).unwrap();
    }

    #[test]
    fn recognises_only_the_missing_part_error() {
        let say = |text: &str| broken_blob(&json!({ "error": text }));
        let name = blob('a');
        let missing = format!("remove /m/blobs/{name}-partial-0: no such file or directory");
        assert_eq!(say(&missing), Some(name.clone()));
        for other in [
            format!("open /m/blobs/{name}: no such file or directory"),
            format!("remove /m/blobs/{name}-partial-0: permission denied"),
            "remove /m/blobs/sha256-abc-partial-0: no such file or directory".into(),
            format!(
                "remove /m/{}-partial-0: no such file or directory",
                blob('z')
            ),
        ] {
            assert_eq!(say(&other), None, "{other}");
        }
        assert_eq!(broken_blob(&json!({ "status": "success" })), None);
    }

    #[test]
    fn repairs_only_a_set_with_missing_parts() {
        let models = folder("repair");
        let name = blob('a');
        let other = write(&models, &format!("{}-partial-3", blob('b')));
        for parts in [&[0, 2][..], &[1, 2], &[]] {
            let files = set(&models, &name, parts);
            repair(&models, &name).unwrap();
            assert!(files.iter().all(|file| !file.exists()), "{parts:?}");
        }
        // Douze morceaux : l'ordre des noms (0, 1, 10, 11, 2…) n'est pas celui des numéros.
        let files = set(&models, &name, &(0..12).collect::<Vec<_>>());
        repair(&models, &name).unwrap();
        assert!(files.iter().all(|file| file.exists()));
        assert!(other.exists());
        repair(&models.join("absent"), &name).unwrap();
        let _ = std::fs::remove_dir_all(models);
    }

    #[test]
    fn sweeps_a_set_only_when_all_of_it_is_stale() {
        let models = folder("stale");
        let name = blob('a');
        let none = HashSet::new();
        // Un seul fichier récent, à chaque place, garde tout.
        for recent in 0..3 {
            let files = set(&models, &name, &[0, 1]);
            for (index, file) in files.iter().enumerate() {
                if index != recent {
                    age(file);
                }
            }
            assert_eq!(sweep_partials(&models, &none, SWEEP_AGE).unwrap(), 0);
            assert!(files.iter().all(|file| file.exists()), "{recent}");
        }
        set(&models, &name, &[0, 1]).iter().for_each(|f| age(f));
        let claimed = HashSet::from([name.replacen('-', ":", 1)]);
        assert_eq!(sweep_partials(&models, &claimed, SWEEP_AGE).unwrap(), 0);
        assert_eq!(sweep_partials(&models, &none, SWEEP_AGE).unwrap(), 3);
        let _ = std::fs::remove_dir_all(models);
    }

    #[cfg(unix)]
    #[test]
    fn an_unreadable_manifest_stops_every_removal() {
        let models = folder("manifest");
        let name = blob('a');
        let digests = HashSet::from([name.replacen('-', ":", 1)]);
        let manifests = models.join("manifests/registry");
        std::fs::create_dir_all(&manifests).unwrap();
        std::os::unix::fs::symlink("absent", manifests.join("broken")).unwrap();
        // Un lien cassé n'empêche rien.
        set(&models, &name, &[]);
        let swept = sweep_partials(&models, &HashSet::new(), Duration::ZERO);
        assert_eq!(swept.unwrap(), 1);
        // Un manifeste illisible, si : on ignore ce qu'il protège.
        let files = set(&models, &name, &[]);
        std::fs::write(manifests.join("1b"), [0xff, 0xfe]).unwrap();
        assert!(sweep_partials(&models, &HashSet::new(), Duration::ZERO).is_err());
        assert!(plan(&models, &digests).is_err());
        assert!(files[0].exists());
        let _ = std::fs::remove_dir_all(models);
    }
}
