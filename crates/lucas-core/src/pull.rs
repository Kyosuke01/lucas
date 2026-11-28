//! Téléchargement d'un modèle : pause, reprise ou arrêt. Il continue même si la
//! page est fermée ou rechargée ; la page le retrouve par `GET /api/models/pulls`.
//! Ollama garde les fichiers partiels sans offrir de les effacer : LUCAS les
//! supprime à l'arrêt, sauf ceux qu'utilise un modèle installé.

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

/// Relève les empreintes et la dernière ligne des lignes complètes.
fn collect(pending: &mut Vec<u8>, chunk: &[u8], digests: &Digests, progress: &Progress) {
    pending.extend_from_slice(chunk);
    while let Some(end) = pending.iter().position(|&b| b == b'\n') {
        let line: Vec<u8> = pending.drain(..=end).collect();
        let value: Value = serde_json::from_slice(&line).unwrap_or_default();
        if value.is_null() {
            continue;
        }
        if let Some(digest) = value["digest"].as_str().filter(|d| valid_digest(d)) {
            lock(digests).insert(digest.to_string());
        }
        *lock(progress) = value;
    }
}

/// Texte de tous les manifestes : les fichiers qu'ils citent servent à un modèle.
fn manifests(directory: &Path, text: &mut String) -> std::io::Result<()> {
    let entries = match std::fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    for entry in entries {
        let path = entry?.path();
        if path.is_dir() {
            manifests(&path, text)?;
        } else {
            text.push_str(&std::fs::read_to_string(&path)?);
        }
    }
    Ok(())
}

/// Fichiers à effacer pour ces empreintes : ceux qu'aucun modèle installé n'utilise.
/// Un fichier de modèle installé n'est jamais retenu, même partagé.
fn plan(models: &Path, digests: &HashSet<String>) -> std::io::Result<Vec<PathBuf>> {
    let mut used = String::new();
    manifests(&models.join("manifests"), &mut used)?;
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
/// qui n'ont pas bougé depuis `min_age`. Renvoie leur nombre.
pub fn sweep_partials(
    models: &Path,
    claimed: &HashSet<String>,
    min_age: Duration,
) -> std::io::Result<usize> {
    let mut used = String::new();
    manifests(&models.join("manifests"), &mut used)?;
    let entries = match std::fs::read_dir(models.join("blobs")) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(0),
        Err(error) => return Err(error),
    };
    let mut removed = 0;
    for entry in entries {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some((blob, _)) = name.split_once("-partial") else {
            continue;
        };
        let digest = blob.replacen('-', ":", 1);
        if used.contains(&digest) || claimed.contains(&digest) {
            continue;
        }
        let age = entry.metadata()?.modified()?.elapsed().unwrap_or_default();
        if age < min_age {
            continue;
        }
        std::fs::remove_file(entry.path())?;
        removed += 1;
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
        let found = match plan(models, &targets) {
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
    let http = app.http.clone();
    let url = format!("{}/api/pull", app.config.ollama_url);
    // Une tâche à part : elle continue même si la page s'en va.
    tokio::spawn(async move {
        let work_digests = digests.clone();
        let work = async move {
            let mut chunks = match send(http.post(url).json(&target)).await {
                Ok(response) => response.bytes_stream(),
                Err(failure) => {
                    let _ = ready.send(Err(failure));
                    return;
                }
            };
            let _ = ready.send(Ok(()));
            let mut pending = Vec::new();
            while let Some(chunk) = chunks.next().await {
                if let Ok(bytes) = &chunk {
                    collect(&mut pending, bytes, &work_digests, &progress);
                }
                // Une page fermée n'arrête rien : le téléchargement va jusqu'au bout.
                let _ = lines.send(chunk);
            }
        };
        // Abandonner `work` coupe la liaison : Ollama cesse alors de télécharger.
        let ending = tokio::select! {
            Ok(ending) = &mut halted => Some(ending),
            () = work => None,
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
