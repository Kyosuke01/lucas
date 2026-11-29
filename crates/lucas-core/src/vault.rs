//! Chiffrement des données par mot de passe, facultatif.
//!
//! Le mot de passe, passé par Argon2id, ouvre deux clés tirées au hasard : l'une
//! chiffre les fichiers du serveur, l'autre, remise à la page, chiffre les
//! discussions du navigateur. AES-256-GCM dans les deux cas. Le mot de passe n'est
//! jamais enregistré : oublié, les données sont irrécupérables.

use crate::{App, ollama::Failure};
use aes_gcm::{
    Aes256Gcm, Nonce,
    aead::{Aead, KeyInit, OsRng, rand_core::RngCore},
};
use argon2::{Algorithm, Argon2, Params, Version};
use axum::{
    Json,
    extract::{Request, State},
    http::{HeaderMap, StatusCode},
    middleware::Next,
    response::{IntoResponse, Response},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    fs, io,
    io::Write,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

/// Fichiers du dossier des données qui contiennent quelque chose de privé.
const FILES: [&str; 3] = ["settings.json", "settings.bak", "aliases.json"];
const RECORD: &str = "vault.json";
/// En-tête d'un fichier chiffré, suivi du nonce puis du contenu.
const MAGIC: &[u8] = b"LUCAS1";
const NONCE: usize = 12;
const MIN_PASSWORD: usize = 8;
/// Coût d'Argon2id : 64 Mio de mémoire, 3 passes.
const MEMORY_KIB: u32 = 64 * 1024;
const PASSES: u32 = 3;
/// En-tête qui porte la session. Pas de cookie : il serait aussi envoyé aux autres ports.
const SESSION: &str = "x-lucas-session";
/// Anciennes clés de navigateur gardées, pour les navigateurs en retard.
const OLDER: usize = 8;
/// Accessibles sans mot de passe : de quoi savoir où l'on en est et déverrouiller.
const PUBLIC: [&str; 5] = [
    "/api/health",
    "/api/ready",
    "/api/instance",
    "/api/vault",
    "/api/vault/unlock",
];

/// Ce que garde `vault.json`.
#[derive(Serialize, Deserialize)]
#[serde(untagged)]
enum Record {
    /// Chiffrement actif : la clé du serveur puis celles du navigateur, chiffrées
    /// par le mot de passe.
    Sealed {
        salt: String,
        memory: u32,
        passes: u32,
        keys: String,
    },
    /// Chiffrement retiré : les clés du navigateur restent, en clair, pour que chaque
    /// navigateur retrouve ses discussions.
    Open { browser: String },
}

#[derive(Clone)]
struct Keys {
    server: [u8; 32],
    /// La clé actuelle d'abord, puis les anciennes.
    browser: Vec<[u8; 32]>,
}

impl Keys {
    /// Les clés du navigateur, telles que la page les attend.
    fn for_page(&self) -> String {
        let encoded: Vec<String> = self.browser.iter().map(|k| STANDARD.encode(k)).collect();
        encoded.join(",")
    }
}

/// Découpe une suite de clés de 32 octets.
fn split_keys(bytes: &[u8]) -> io::Result<Vec<[u8; 32]>> {
    let (keys, rest) = bytes.as_chunks::<32>();
    if !rest.is_empty() {
        return Err(io::Error::other("clés illisibles"));
    }
    Ok(keys.to_vec())
}

#[derive(Default)]
struct Inner {
    sealed: bool,
    /// Présentes une fois le mot de passe donné, jusqu'à l'arrêt de LUCAS.
    keys: Option<Keys>,
    sessions: HashSet<String>,
}

#[derive(Clone, Default)]
pub struct Vault {
    directory: Option<PathBuf>,
    inner: Arc<Mutex<Inner>>,
    /// Une seule dérivation à la fois : chacune prend 64 Mio.
    turn: Arc<tokio::sync::Mutex<()>>,
    /// Tenu pendant chaque écriture et chaque changement d'état : un fichier écrit
    /// chiffré pendant qu'on retire le mot de passe serait perdu.
    files: Arc<Mutex<()>>,
}

fn random<const N: usize>() -> [u8; N] {
    let mut bytes = [0u8; N];
    OsRng.fill_bytes(&mut bytes);
    bytes
}

fn derive(password: &str, salt: &[u8], memory: u32, passes: u32) -> io::Result<[u8; 32]> {
    let refused = |error: argon2::Error| io::Error::other(error.to_string());
    let params = Params::new(memory, passes, 1, Some(32)).map_err(refused)?;
    let mut key = [0u8; 32];
    Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
        .hash_password_into(password.as_bytes(), salt, &mut key)
        .map_err(refused)?;
    Ok(key)
}

fn encrypt(key: &[u8; 32], plain: &[u8]) -> io::Result<Vec<u8>> {
    let nonce: [u8; NONCE] = random();
    let sealed = Aes256Gcm::new(key.into())
        .encrypt(Nonce::from_slice(&nonce), plain)
        .map_err(|_| io::Error::other("chiffrement impossible"))?;
    Ok([MAGIC, &nonce, &sealed].concat())
}

fn decrypt(key: &[u8; 32], data: &[u8]) -> io::Result<Vec<u8>> {
    let refused = || io::Error::new(io::ErrorKind::InvalidData, "déchiffrement impossible");
    let rest = data.strip_prefix(MAGIC).ok_or_else(refused)?;
    let (nonce, sealed) = rest.split_at_checked(NONCE).ok_or_else(refused)?;
    Aes256Gcm::new(key.into())
        .decrypt(Nonce::from_slice(nonce), sealed)
        .map_err(|_| refused())
}

/// Écrit à côté puis remplace ; lisible par LUCAS seul.
fn replace(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let temporary = path.with_extension("tmp");
    let _ = fs::remove_file(&temporary);
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = options.open(&temporary)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    fs::rename(temporary, path)
}

impl Vault {
    /// Sans dossier de données, rien n'est chiffré.
    pub fn open(directory: Option<PathBuf>) -> Self {
        let sealed = directory.as_deref().is_some_and(|directory| {
            match fs::read(directory.join(RECORD)) {
                // Illisible : rester verrouillé plutôt que d'écrire en clair par-dessus.
                Ok(bytes) => !matches!(serde_json::from_slice(&bytes), Ok(Record::Open { .. })),
                Err(error) => error.kind() != io::ErrorKind::NotFound,
            }
        });
        Self {
            directory,
            inner: Arc::new(Mutex::new(Inner {
                sealed,
                ..Inner::default()
            })),
            turn: Arc::default(),
            files: Arc::default(),
        }
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn files(&self) -> MutexGuard<'_, ()> {
        self.files.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Chiffré et sans mot de passe donné depuis le démarrage.
    pub fn is_locked(&self) -> bool {
        let inner = self.lock();
        inner.sealed && inner.keys.is_none()
    }

    fn allows(&self, session: Option<&str>) -> bool {
        let inner = self.lock();
        !inner.sealed || session.is_some_and(|session| inner.sessions.contains(session))
    }

    /// Contenu en clair d'un fichier du dossier des données.
    pub fn read(&self, path: &Path) -> io::Result<Vec<u8>> {
        let bytes = fs::read(path)?;
        if !bytes.starts_with(MAGIC) {
            return Ok(bytes);
        }
        let keys = self.lock().keys.clone();
        let keys = keys.ok_or_else(|| io::Error::other("LUCAS est verrouillé"))?;
        decrypt(&keys.server, &bytes)
    }

    /// Enregistre un fichier, chiffré si le chiffrement est actif.
    pub fn write(&self, path: &Path, plain: &[u8]) -> io::Result<()> {
        let _files = self.files();
        self.store(path, plain)
    }

    /// `write`, pour qui tient déjà `files`.
    fn store(&self, path: &Path, plain: &[u8]) -> io::Result<()> {
        let (sealed, keys) = {
            let inner = self.lock();
            (inner.sealed, inner.keys.clone())
        };
        if !sealed {
            return replace(path, plain);
        }
        let keys = keys.ok_or_else(|| io::Error::other("LUCAS est verrouillé"))?;
        replace(path, &encrypt(&keys.server, plain)?)
    }

    fn directory(&self) -> io::Result<&Path> {
        let missing = || io::Error::other("aucun dossier de données");
        self.directory.as_deref().ok_or_else(missing)
    }

    fn record(&self) -> io::Result<Option<Record>> {
        match fs::read(self.directory()?.join(RECORD)) {
            Ok(bytes) => Ok(Some(serde_json::from_slice(&bytes)?)),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error),
        }
    }

    fn save_record(&self, record: &Record) -> io::Result<()> {
        replace(
            &self.directory()?.join(RECORD),
            &serde_json::to_vec(record)?,
        )
    }

    /// Réécrit les fichiers privés dans l'état voulu par `write`.
    fn rewrite(&self, write: impl Fn(&Path, &[u8]) -> io::Result<()>) -> io::Result<()> {
        let directory = self.directory()?;
        for name in FILES {
            let path = directory.join(name);
            if !path.exists() {
                continue;
            }
            match self.read(&path) {
                Ok(plain) => write(&path, &plain)?,
                // Altéré : mis de côté sous un nom neuf, pour ne pas enfermer le reste.
                Err(error) if error.kind() == io::ErrorKind::InvalidData => {
                    let aside = SystemTime::now()
                        .duration_since(UNIX_EPOCH)
                        .map_or(0, |d| d.as_nanos());
                    eprintln!("{name} illisible, mis de côté : {error}");
                    fs::rename(&path, directory.join(format!("{name}.altere-{aside}")))?;
                }
                Err(error) => return Err(error),
            }
        }
        Ok(())
    }

    /// Les clés que ce mot de passe ouvre ; `None` s'il n'est pas le bon.
    fn keys_for(&self, password: &str) -> io::Result<Option<Keys>> {
        let Some(Record::Sealed {
            salt,
            memory,
            passes,
            keys,
        }) = self.record()?
        else {
            return Err(io::Error::other("le chiffrement n'est pas actif"));
        };
        let salt = STANDARD.decode(salt).map_err(io::Error::other)?;
        let keys = STANDARD.decode(keys).map_err(io::Error::other)?;
        let Ok(opened) = decrypt(&derive(password, &salt, memory, passes)?, &keys) else {
            return Ok(None);
        };
        let mut all = split_keys(&opened)?;
        if all.len() < 2 {
            return Err(io::Error::other("clés illisibles"));
        }
        Ok(Some(Keys {
            server: all.remove(0),
            browser: all,
        }))
    }

    /// Active le chiffrement et chiffre les fichiers déjà là.
    fn enable(&self, password: &str) -> io::Result<Keys> {
        // Une clé neuve à chaque activation : une ancienne copie n'ouvre pas la suite.
        // Les précédentes restent pour relire les navigateurs en retard.
        let older = match self.record()? {
            Some(Record::Open { browser }) => {
                split_keys(&STANDARD.decode(browser).map_err(io::Error::other)?)?
            }
            Some(Record::Sealed { .. }) => {
                return Err(io::Error::other("le chiffrement est déjà actif"));
            }
            None => Vec::new(),
        };
        let mut browser = vec![random()];
        browser.extend(older.into_iter().take(OLDER));
        let keys = Keys {
            server: random(),
            browser,
        };
        let salt: [u8; 16] = random();
        let wrapping = derive(password, &salt, MEMORY_KIB, PASSES)?;
        let _files = self.files();
        let all = [&keys.server[..], &keys.browser.concat()].concat();
        // Le coffre d'abord : un arrêt ici laisse des fichiers en clair, encore lisibles,
        // que le prochain déverrouillage chiffre.
        self.save_record(&Record::Sealed {
            salt: STANDARD.encode(salt),
            memory: MEMORY_KIB,
            passes: PASSES,
            keys: STANDARD.encode(encrypt(&wrapping, &all)?),
        })?;
        {
            let mut inner = self.lock();
            inner.sealed = true;
            inner.keys = Some(keys.clone());
        }
        self.rewrite(|path, plain| self.store(path, plain))?;
        Ok(keys)
    }

    fn unlock(&self, password: &str) -> io::Result<Option<Keys>> {
        let Some(keys) = self.keys_for(password)? else {
            return Ok(None);
        };
        let _files = self.files();
        self.lock().keys = Some(keys.clone());
        self.rewrite(|path, plain| self.store(path, plain))?;
        Ok(Some(keys))
    }

    /// Déchiffre les fichiers et retire le mot de passe.
    fn disable(&self, password: &str) -> io::Result<Option<Keys>> {
        let Some(keys) = self.keys_for(password)? else {
            return Ok(None);
        };
        let _files = self.files();
        self.lock().keys = Some(keys.clone());
        // Les fichiers d'abord : un arrêt ici laisse le coffre fermé sur des fichiers
        // en clair, que le prochain déverrouillage rechiffre.
        self.rewrite(replace)?;
        self.save_record(&Record::Open {
            browser: STANDARD.encode(keys.browser.concat()),
        })?;
        *self.lock() = Inner::default();
        Ok(Some(keys))
    }

    fn new_session(&self) -> String {
        let session: String = random::<32>().iter().map(|b| format!("{b:02x}")).collect();
        self.lock().sessions.insert(session.clone());
        session
    }
}

fn session(headers: &HeaderMap) -> Option<&str> {
    headers.get(SESSION)?.to_str().ok()
}

/// Chiffrement actif : l'API ne répond qu'à qui a donné le mot de passe.
pub async fn guard(State(app): State<App>, request: Request, next: Next) -> Response {
    let path = request.uri().path();
    let open = !path.starts_with("/api/")
        || PUBLIC.contains(&path)
        || app.vault.allows(session(request.headers()));
    if open {
        next.run(request).await
    } else {
        let message = "LUCAS est verrouillé.";
        Failure(StatusCode::LOCKED, message.into()).into_response()
    }
}

/// `open` : cette page peut utiliser l'API. `key` : clés du navigateur, données ici
/// seulement quand le chiffrement a été retiré, pour déchiffrer ce qui reste.
pub async fn status(State(app): State<App>, headers: HeaderMap) -> Json<Value> {
    let enabled = app.vault.lock().sealed;
    let key = match app.vault.record() {
        Ok(Some(Record::Open { browser })) if !enabled => STANDARD
            .decode(browser)
            .ok()
            .and_then(|bytes| split_keys(&bytes).ok())
            .map(|browser| {
                Keys {
                    server: [0; 32],
                    browser,
                }
                .for_page()
            }),
        _ => None,
    };
    Json(json!({
        "available": app.vault.directory.is_some(),
        "enabled": enabled,
        "open": app.vault.allows(session(&headers)),
        "key": key,
    }))
}

#[derive(Deserialize)]
pub struct Password {
    password: String,
}

enum Change {
    Enable,
    Unlock,
    Disable,
}

/// Applique `change` hors des tâches asynchrones, puis relit réglages et noms.
async fn apply(app: &App, change: Change, password: String) -> Result<Keys, Failure> {
    let _turn = app.vault.turn.lock().await;
    let vault = app.vault.clone();
    let outcome = tokio::task::spawn_blocking(move || match change {
        Change::Enable => vault.enable(&password).map(Some),
        Change::Unlock => vault.unlock(&password),
        Change::Disable => vault.disable(&password),
    })
    .await
    .map_err(io::Error::other)
    .and_then(|outcome| outcome);
    match outcome {
        Ok(Some(keys)) => {
            app.settings.reload();
            app.aliases.reload();
            Ok(keys)
        }
        Ok(None) => {
            // Ralentit les essais à la chaîne.
            tokio::time::sleep(Duration::from_secs(1)).await;
            Err(Failure(
                StatusCode::UNAUTHORIZED,
                "Mot de passe incorrect.".into(),
            ))
        }
        Err(error) => Err(Failure(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("Chiffrement : {error}."),
        )),
    }
}

/// Les clés du navigateur et la session qui ouvre l'API à cet onglet.
fn opened(app: &App, keys: &Keys) -> Json<Value> {
    Json(json!({ "key": keys.for_page(), "session": app.vault.new_session() }))
}

pub async fn enable(
    State(app): State<App>,
    Json(Password { password }): Json<Password>,
) -> Result<Json<Value>, Failure> {
    if app.vault.directory.is_none() {
        let message = "Sans dossier de données, rien ne peut être chiffré.";
        return Err(Failure(StatusCode::CONFLICT, message.into()));
    }
    if app.vault.lock().sealed {
        let message = "Le chiffrement est déjà actif.";
        return Err(Failure(StatusCode::CONFLICT, message.into()));
    }
    if password.chars().count() < MIN_PASSWORD {
        let message = "Le mot de passe compte au moins 8 caractères.";
        return Err(Failure(StatusCode::BAD_REQUEST, message.into()));
    }
    let keys = apply(&app, Change::Enable, password).await?;
    Ok(opened(&app, &keys))
}

pub async fn unlock(
    State(app): State<App>,
    Json(Password { password }): Json<Password>,
) -> Result<Json<Value>, Failure> {
    let keys = apply(&app, Change::Unlock, password).await?;
    Ok(opened(&app, &keys))
}

pub async fn disable(
    State(app): State<App>,
    Json(Password { password }): Json<Password>,
) -> Result<Json<Value>, Failure> {
    let keys = apply(&app, Change::Disable, password).await?;
    Ok(Json(json!({ "key": keys.for_page() })))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("lucas-vault-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn contains(bytes: &[u8], text: &str) -> bool {
        bytes.windows(text.len()).any(|w| w == text.as_bytes())
    }

    #[test]
    fn encrypts_every_private_file_and_gives_them_back() {
        let dir = folder("cycle");
        for name in FILES {
            fs::write(dir.join(name), format!("secret de {name}")).unwrap();
        }
        let vault = Vault::open(Some(dir.clone()));
        let keys = vault.enable("mot de passe sûr").unwrap();
        for name in FILES {
            let path = dir.join(name);
            assert!(!contains(&fs::read(&path).unwrap(), "secret"), "{name}");
            assert_eq!(
                vault.read(&path).unwrap(),
                format!("secret de {name}").into_bytes()
            );
        }
        // Ni le mot de passe ni les clés ne sont écrits en clair.
        let record = fs::read(dir.join(RECORD)).unwrap();
        assert!(!contains(&record, "mot de passe"));
        assert!(!contains(&record, &keys.for_page()));

        // Après un redémarrage, tout est fermé jusqu'au bon mot de passe.
        let restarted = Vault::open(Some(dir.clone()));
        assert!(restarted.is_locked());
        let settings = dir.join("settings.json");
        assert!(restarted.read(&settings).is_err());
        assert!(restarted.write(&settings, b"par-dessus").is_err());
        assert!(restarted.unlock("mauvais mot de passe").unwrap().is_none());
        assert!(restarted.is_locked());
        let again = restarted.unlock("mot de passe sûr").unwrap().unwrap();
        assert_eq!(again.browser, keys.browser);
        assert_eq!(
            restarted.read(&settings).unwrap(),
            b"secret de settings.json"
        );

        assert!(restarted.disable("mauvais mot de passe").unwrap().is_none());
        restarted.disable("mot de passe sûr").unwrap().unwrap();
        for name in FILES {
            assert!(
                contains(&fs::read(dir.join(name)).unwrap(), "secret"),
                "{name}"
            );
        }
        assert!(!Vault::open(Some(dir.clone())).is_locked());
        // Réactivé : clés neuves, l'ancienne gardée pour relire.
        let next = restarted.enable("autre mot de passe").unwrap();
        assert_ne!(next.browser[0], keys.browser[0]);
        assert_eq!(next.browser[1..], keys.browser[..]);
        assert_ne!(next.server, keys.server);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn every_private_file_is_listed_and_alone_is_enough() {
        // En dur : une liste raccourcie doit se voir.
        for name in ["settings.json", "settings.bak", "aliases.json"] {
            let dir = folder(name);
            fs::write(dir.join(name), "secret").unwrap();
            let vault = Vault::open(Some(dir.clone()));
            vault.enable("mot de passe sûr").unwrap();
            assert!(
                !contains(&fs::read(dir.join(name)).unwrap(), "secret"),
                "{name}"
            );
            let _ = fs::remove_dir_all(dir);
        }
    }

    #[test]
    fn activations_use_new_salts_and_cannot_overlap() {
        let dir = folder("salt");
        let vault = Vault::open(Some(dir.clone()));
        let salt = || -> Value {
            let record: Value =
                serde_json::from_slice(&fs::read(dir.join(RECORD)).unwrap()).unwrap();
            record["salt"].clone()
        };
        vault.enable("mot de passe sûr").unwrap();
        let first = salt();
        let record = fs::read(dir.join(RECORD)).unwrap();
        assert!(vault.enable("un second").is_err());
        assert_eq!(fs::read(dir.join(RECORD)).unwrap(), record);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(dir.join(RECORD)).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        vault.disable("mot de passe sûr").unwrap().unwrap();
        vault.enable("mot de passe sûr").unwrap();
        assert_ne!(salt(), first);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn a_failed_change_leaves_everything_readable() {
        let dir = folder("failure");
        let settings = dir.join("settings.json");
        fs::write(&settings, "reglage").unwrap();
        // Un dossier à la place du fichier temporaire : l'écriture échoue.
        let block = dir.join("settings.tmp");
        fs::create_dir(&block).unwrap();
        fs::write(block.join("plein"), "x").unwrap();
        let vault = Vault::open(Some(dir.clone()));
        assert!(vault.enable("mot de passe sûr").is_err());
        let restarted = Vault::open(Some(dir.clone()));
        assert!(restarted.unlock("mot de passe sûr").is_err());
        assert_eq!(restarted.read(&settings).unwrap(), b"reglage");
        fs::remove_dir_all(&block).unwrap();
        assert!(restarted.unlock("mot de passe sûr").unwrap().is_some());
        assert!(!contains(&fs::read(&settings).unwrap(), "reglage"));

        fs::create_dir(&block).unwrap();
        fs::write(block.join("plein"), "x").unwrap();
        assert!(restarted.disable("mot de passe sûr").is_err());
        let again = Vault::open(Some(dir.clone()));
        assert!(again.is_locked(), "retrait inachevé annoncé comme fait");
        fs::remove_dir_all(&block).unwrap();
        again.unlock("mot de passe sûr").unwrap().unwrap();
        assert_eq!(again.read(&settings).unwrap(), b"reglage");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn an_unreadable_record_keeps_the_vault_closed() {
        let dir = folder("record");
        fs::create_dir(dir.join(RECORD)).unwrap();
        assert!(Vault::open(Some(dir.clone())).is_locked());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn a_damaged_file_does_not_lock_the_rest() {
        let dir = folder("damaged");
        for name in FILES {
            fs::write(dir.join(name), "intact").unwrap();
        }
        let vault = Vault::open(Some(dir.clone()));
        vault.enable("mot de passe sûr").unwrap();
        fs::write(dir.join("settings.json"), b"LUCAS1abime-abime-abime-abime").unwrap();
        let restarted = Vault::open(Some(dir.clone()));
        assert!(restarted.unlock("mot de passe sûr").unwrap().is_some());
        assert!(!dir.join("settings.json").exists());
        let kept = fs::read_dir(&dir)
            .unwrap()
            .filter(|entry| {
                let name = entry.as_ref().unwrap().file_name();
                name.to_string_lossy().starts_with("settings.json.altere-")
            })
            .count();
        assert_eq!(kept, 1);
        assert_eq!(
            restarted.read(&dir.join("aliases.json")).unwrap(),
            b"intact"
        );
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn a_write_during_a_removal_stays_readable() {
        let dir = folder("race");
        let vault = Vault::open(Some(dir.clone()));
        vault.enable("mot de passe sûr").unwrap();
        let path = dir.join("settings.json");
        let writing = {
            let (vault, path) = (vault.clone(), path.clone());
            std::thread::spawn(move || {
                for _ in 0..400 {
                    vault.write(&path, b"reglage").unwrap();
                    std::thread::sleep(Duration::from_millis(1));
                }
            })
        };
        for _ in 0..3 {
            vault.disable("mot de passe sûr").unwrap().unwrap();
            assert_eq!(vault.read(&path).unwrap_or_default(), b"reglage");
            vault.enable("mot de passe sûr").unwrap();
        }
        writing.join().unwrap();
        vault.disable("mot de passe sûr").unwrap().unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"reglage");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn rejects_altered_data_and_stays_closed_on_a_broken_record() {
        let key = random();
        let mut sealed = encrypt(&key, b"contenu").unwrap();
        assert_eq!(decrypt(&key, &sealed).unwrap(), b"contenu");
        assert_ne!(
            sealed,
            encrypt(&key, b"contenu").unwrap(),
            "nonce réutilisé"
        );
        *sealed.last_mut().unwrap() ^= 1;
        assert!(decrypt(&key, &sealed).is_err());
        assert!(decrypt(&key, b"LUCAS1court").is_err());

        let dir = folder("broken");
        fs::write(dir.join(RECORD), "{").unwrap();
        let vault = Vault::open(Some(dir.clone()));
        assert!(vault.is_locked());
        assert!(vault.write(&dir.join("settings.json"), b"x").is_err());
        assert!(vault.enable("mot de passe sûr").is_err());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn uses_argon2id_at_the_announced_cost() {
        let dir = folder("cost");
        let vault = Vault::open(Some(dir.clone()));
        vault.enable("mot de passe sûr").unwrap();
        let record: Value = serde_json::from_slice(&fs::read(dir.join(RECORD)).unwrap()).unwrap();
        assert_eq!(record["memory"], 65536);
        assert_eq!(record["passes"], 3);
        // La clé dépend du mot de passe et du sel.
        let key = |password, salt: u8| derive(password, &[salt; 16], MEMORY_KIB, PASSES).unwrap();
        assert_eq!(key("a", 0), key("a", 0));
        assert_ne!(key("a", 0), key("a", 1));
        assert_ne!(key("a", 0), key("b", 0));
        let _ = fs::remove_dir_all(dir);
    }
}
