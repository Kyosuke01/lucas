//! Cœur de LUCAS : sert l'interface et relaie les demandes vers Ollama.

mod aliases;
mod files;
mod guard;
mod import;
mod jobs;
mod names;
mod ollama;
mod persona;
mod providers;
mod pull;
mod sandbox;
mod settings;
mod setup;
mod system;
mod title;
mod ui;
mod vault;
mod voice;

use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, State},
    middleware,
    routing::{get, post},
};
use serde_json::{Value, json};

pub use sandbox::run as run_sandbox;

const SERVICE: &str = "LUCAS Core";
const VERSION: &str = env!("CARGO_PKG_VERSION");
/// Tout l'historique est renvoyé à chaque message : la limite par défaut (2 Mo) est trop basse.
const CHAT_LIMIT: usize = 32 * 1024 * 1024;

#[derive(Clone)]
pub struct Config {
    /// Modèle proposé par défaut.
    pub model: String,
    /// Adresse de l'API Ollama, sans barre finale.
    pub ollama_url: String,
    /// Dossier des données (noms d'affichage, réglages, imports) ;
    /// `None` : en mémoire seulement.
    pub data: Option<std::path::PathBuf>,
    /// Dossier partagé avec le bac à sable qui examine les fichiers joints ;
    /// `None` : pas de pièces jointes.
    pub uploads: Option<std::path::PathBuf>,
    /// Dossier des modèles d'Ollama, pour effacer les téléchargements arrêtés ;
    /// `None` : les fichiers partiels restent.
    pub ollama_models: Option<std::path::PathBuf>,
    /// Prise Unix du service vocal ; `None` : pas de voix.
    pub voice_socket: Option<std::path::PathBuf>,
}

#[derive(Clone)]
struct App {
    config: Config,
    http: reqwest::Client,
    /// Client du service vocal, relié à sa prise.
    voice: Option<reqwest::Client>,
    /// Noms en cours d'écriture dans Ollama.
    busy: names::Busy,
    aliases: aliases::Aliases,
    settings: settings::Store,
    /// Réponses en cours ou récentes.
    jobs: jobs::Jobs,
    /// Téléchargements en cours.
    pulls: pull::Pulls,
    /// Chiffrement des données par mot de passe.
    vault: vault::Vault,
}

pub fn router(config: Config) -> Router {
    build(config).0
}

/// Comme `router`, et télécharge le modèle par défaut tant qu'il manque.
pub fn router_with_default_model(config: Config) -> Router {
    let (router, app) = build(config);
    tokio::spawn(setup::ensure_default(app));
    router
}

fn build(config: Config) -> (Router, App) {
    if let Some(data) = &config.data {
        import::clean(data);
    }
    if let Some(uploads) = &config.uploads {
        files::clean(uploads);
    }
    let vault = vault::Vault::open(config.data.clone());
    let data = |name: &str| config.data.as_ref().map(|d| d.join(name));
    let app = App {
        jobs: jobs::Jobs::default(),
        pulls: pull::Pulls::default(),
        aliases: aliases::Aliases::load(data("aliases.json"), vault.clone()),
        settings: settings::Store::load(data("settings.json"), vault.clone()),
        vault,
        voice: voice::client(config.voice_socket.as_deref()),
        config,
        busy: names::Busy::default(),
        // Ollama est local : aucun proxy système ne doit s'interposer.
        http: reqwest::Client::builder()
            .no_proxy()
            // Une redirection ne doit pas emmener une clé d'API ailleurs.
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(std::time::Duration::from_secs(10))
            .build()
            .expect("client HTTP"),
    };
    let router = Router::new()
        .merge(ui::routes())
        .route("/api/health", get(health))
        .route("/api/ready", get(ready))
        .route("/api/models", get(ollama::list).delete(ollama::remove))
        .route("/api/models/pull", post(pull::start).delete(pull::cancel))
        .route("/api/models/pause", post(pull::pause))
        .route("/api/models/pulls", get(pull::list))
        .route("/api/instance", get(setup::instance))
        .route("/api/vault", get(vault::status))
        .route("/api/vault/enable", post(vault::enable))
        .route("/api/vault/unlock", post(vault::unlock))
        .route("/api/vault/disable", post(vault::disable))
        .route("/api/models/rename", post(ollama::rename))
        .route(
            "/api/models/import",
            post(import::upload).layer(DefaultBodyLimit::disable()),
        )
        .route("/api/settings", get(settings::read).put(settings::write))
        .route("/api/system", get(system::info))
        .route("/api/title", post(title::write))
        .route(
            "/api/chat",
            post(ollama::chat).layer(DefaultBodyLimit::max(CHAT_LIMIT)),
        )
        .route("/api/chat/{id}", get(jobs::follow).delete(jobs::cancel))
        .route("/api/voice", get(voice::status))
        .route(
            "/api/voice/transcribe",
            post(voice::transcribe).layer(DefaultBodyLimit::max(voice::AUDIO_LIMIT)),
        )
        .route("/api/voice/speak", post(voice::speak))
        .route(
            "/api/files",
            post(files::upload).layer(DefaultBodyLimit::disable()),
        )
        .layer(middleware::from_fn_with_state(app.clone(), vault::guard))
        .layer(middleware::from_fn(guard::local_only))
        .with_state(app.clone());
    (router, app)
}

async fn health() -> Json<Value> {
    Json(json!({ "status": "ok", "service": SERVICE, "version": VERSION }))
}

async fn ready(State(app): State<App>) -> Json<Value> {
    Json(json!({ "ready": true, "model": app.config.model }))
}
