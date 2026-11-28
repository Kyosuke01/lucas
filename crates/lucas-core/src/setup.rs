//! Premier démarrage : LUCAS télécharge lui-même le modèle par défaut, comme s'il
//! avait été demandé à la main. L'identifiant d'installation dit à la page si les
//! discussions du navigateur appartiennent encore à ces données.

use crate::{
    App,
    names::canonical,
    ollama::{Target, installed},
    pull,
};
use axum::{Json, extract::State};
use serde_json::{Value, json};
use std::{io::Read, path::Path, time::Duration};

/// Fichier posé quand le modèle par défaut est installé : pas de nouveau téléchargement
/// si l'utilisateur le supprime ensuite.
const MARKER: &str = "default-model.ok";
const ID_FILE: &str = "instance";

/// Identifiant créé avec le dossier de données : neuf après `docker compose down -v`.
fn instance_id(data: &Path) -> std::io::Result<String> {
    let path = data.join(ID_FILE);
    if let Ok(id) = std::fs::read_to_string(&path) {
        let id = id.trim();
        if !id.is_empty() {
            return Ok(id.to_string());
        }
    }
    let mut bytes = [0u8; 16];
    std::fs::File::open("/dev/urandom")?.read_exact(&mut bytes)?;
    let id: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    std::fs::write(&path, &id)?;
    Ok(id)
}

/// `{"id": …}`, ou `null` sans dossier de données.
pub async fn instance(State(app): State<App>) -> Json<Value> {
    let id = app
        .config
        .data
        .as_deref()
        .and_then(|data| instance_id(data).ok());
    Json(json!({ "id": id }))
}

/// Télécharge le modèle par défaut tant qu'il manque. Le téléchargement se poursuit
/// hors de toute page, comme les autres.
pub async fn ensure_default(app: App) {
    let model = app.config.model.clone();
    let marker = app.config.data.as_ref().map(|data| data.join(MARKER));
    if marker.as_ref().is_some_and(|marker| marker.exists()) {
        return;
    }
    loop {
        if let Ok(tags) = installed(&app).await {
            if tags
                .models
                .iter()
                .any(|m| canonical(&m.name) == canonical(&model))
            {
                if let Some(marker) = &marker {
                    let _ = std::fs::write(marker, &model);
                }
                return;
            }
            if !pull::pending(&app, &model) {
                // La réponse n'est pas lue : le téléchargement se poursuit sans page.
                let _ = pull::start(
                    State(app.clone()),
                    Json(Target {
                        model: model.clone(),
                    }),
                )
                .await;
            }
        }
        tokio::time::sleep(Duration::from_secs(5)).await;
    }
}
