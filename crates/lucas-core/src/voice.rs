//! Relais vers le service vocal (`lucas-voice`) : transcription et synthèse locales.
//! La page passe par ici pour que les protections de LUCAS s'appliquent à la voix.

use crate::{App, ollama::Failure};
use axum::{
    Json,
    body::{Body, Bytes},
    extract::{Query, State},
    http::{StatusCode, header},
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{path::Path, time::Duration};

/// Taille d'un enregistrement, au plus (la même que celle du service).
pub const AUDIO_LIMIT: usize = 10 * 1024 * 1024;
/// Texte lu d'une traite, au plus ; la page découpe les réponses plus longues.
const MAX_TEXT: usize = 5000;
/// Langues et voix proposées (les mêmes que celles du service).
const LANGUAGES: [&str; 2] = ["fr", "en"];
const VOICES: [&str; 5] = ["claire", "claire-en", "siwis", "pierre", "alba"];
/// La première dictée peut attendre la fin d'une autre.
const PATIENCE: Duration = Duration::from_secs(3 * 60);

/// Le service vocal n'a aucun réseau : on le joint par une prise Unix.
pub fn client(socket: Option<&Path>) -> Option<reqwest::Client> {
    #[cfg(unix)]
    return socket.map(|socket| {
        reqwest::Client::builder()
            .unix_socket(socket)
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("client HTTP")
    });
    #[cfg(not(unix))]
    {
        let _ = socket;
        None
    }
}

pub async fn status(State(app): State<App>) -> Json<Value> {
    Json(json!({ "available": app.voice.is_some() }))
}

fn silent() -> Failure {
    let message = "Le service vocal ne répond pas.";
    Failure(StatusCode::BAD_GATEWAY, message.into())
}

/// Envoie au service ; seul son refus d'une demande est montré tel quel.
async fn forward(
    app: &App,
    path: &str,
    kind: &str,
    body: impl Into<reqwest::Body>,
) -> Result<reqwest::Response, Failure> {
    let Some(client) = &app.voice else {
        let message = "La voix n'est pas installée.";
        return Err(Failure(StatusCode::SERVICE_UNAVAILABLE, message.into()));
    };
    // Le nom d'hôte ne sert à rien : la prise désigne le service.
    let request = client
        .post(format!("http://voice{path}"))
        .header(header::CONTENT_TYPE, kind)
        .timeout(PATIENCE)
        .body(body);
    let response = request.send().await.map_err(|_| silent())?;
    let status = response.status();
    if status.is_success() {
        return Ok(response);
    }
    if status.as_u16() != 400 {
        return Err(silent());
    }
    let refusal = response.json::<Value>().await.map_err(|_| silent())?;
    let message = refusal["error"].as_str().ok_or_else(silent)?;
    Err(Failure(StatusCode::BAD_REQUEST, message.into()))
}

/// Valeur d'une liste fermée ; la première si rien n'est demandé.
fn choice(asked: Option<&str>, known: &[&'static str]) -> Result<&'static str, Failure> {
    let asked = asked.unwrap_or(known[0]);
    known.iter().find(|k| **k == asked).copied().ok_or_else(|| {
        let message = "Réglage de la voix inconnu.";
        Failure(StatusCode::BAD_REQUEST, message.into())
    })
}

#[derive(Deserialize)]
pub struct Heard {
    language: Option<String>,
    /// On attend l'appel « Dis Lucas » : un indice aide à le reconnaître.
    #[serde(default)]
    call: bool,
}

pub async fn transcribe(
    State(app): State<App>,
    Query(Heard { language, call }): Query<Heard>,
    audio: Bytes,
) -> Result<Json<Value>, Failure> {
    let language = choice(language.as_deref(), &LANGUAGES)?;
    if audio.is_empty() {
        let message = "Enregistrement vide.";
        return Err(Failure(StatusCode::BAD_REQUEST, message.into()));
    }
    let hint = if call { "&call=1" } else { "" };
    let path = format!("/transcribe?language={language}{hint}");
    let response = forward(&app, &path, "application/octet-stream", audio).await?;
    let answer = response.json::<Value>().await.map_err(|_| silent())?;
    let text = answer["text"].as_str().ok_or_else(silent)?;
    Ok(Json(json!({ "text": text })))
}

#[derive(Deserialize)]
pub struct Speech {
    text: String,
    voice: Option<String>,
}

pub async fn speak(
    State(app): State<App>,
    Json(Speech { text, voice }): Json<Speech>,
) -> Result<Response, Failure> {
    let invalid = |message: &str| Failure(StatusCode::BAD_REQUEST, message.into());
    let text = text.trim();
    if text.is_empty() {
        return Err(invalid("Rien à lire."));
    }
    if text.chars().count() > MAX_TEXT {
        return Err(invalid("Texte trop long."));
    }
    let voice = choice(voice.as_deref(), &VOICES)?;
    let body = json!({ "text": text, "voice": voice }).to_string();
    let response = forward(&app, "/speak", "application/json", body).await?;
    let audio = Body::from_stream(response.bytes_stream());
    Ok(([(header::CONTENT_TYPE, "audio/wav")], audio).into_response())
}
