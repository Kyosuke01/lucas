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
use std::{path::Path, time::Duration};
use tokio::io::AsyncReadExt;

/// Fichier posé quand le modèle par défaut est installé : pas de nouveau téléchargement
/// si l'utilisateur le supprime ensuite.
const MARKER: &str = "default-model.ok";
const ID_FILE: &str = "instance";

/// Identifiant créé avec le dossier de données : neuf après `docker compose down -v`.
async fn instance_id(data: &Path) -> std::io::Result<String> {
    let path = data.join(ID_FILE);
    if let Ok(id) = tokio::fs::read_to_string(&path).await {
        let id = id.trim();
        if !id.is_empty() {
            return Ok(id.to_string());
        }
    }
    let mut bytes = [0u8; 16];
    tokio::fs::File::open("/dev/urandom")
        .await?
        .read_exact(&mut bytes)
        .await?;
    let id: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    tokio::fs::write(&path, &id).await?;
    Ok(id)
}

/// `{"id": …}`, ou `null` sans dossier de données.
pub async fn instance(State(app): State<App>) -> Json<Value> {
    let id = match app.config.data.as_deref() {
        Some(data) => instance_id(data).await.ok(),
        None => None,
    };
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
                    let _ = tokio::fs::write(marker, &model).await;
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
