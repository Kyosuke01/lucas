#[allow(dead_code)]
#[path = "../src/persona.rs"]
mod persona;

use axum::{
    Json, Router,
    body::Body,
    extract::DefaultBodyLimit,
    http::{Request, StatusCode},
    response::IntoResponse,
    routing::{delete, get, post},
};
use futures_util::StreamExt;
use lucas_core::{Config, router};
use serde_json::{Value, json};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicUsize, Ordering},
};
use tower::ServiceExt;

/// Appelle LUCAS comme le ferait sa page, et renvoie statut et corps.
async fn call(ollama_url: &str, request: Request<Body>) -> (StatusCode, String) {
    let config = Config {
        model: "modele-test".into(),
        ollama_url: ollama_url.into(),
        data: None,
        uploads: None,
        ollama_models: None,
        voice_socket: None,
    };
    let response = router(config).oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
        .await
        .unwrap();
    (status, String::from_utf8(bytes.to_vec()).unwrap())
}

fn request(method: &str, path: &str, body: Value) -> Request<Body> {
    Request::builder()
        .method(method)
        .uri(path)
        .header("host", "localhost:8080")
        .header("origin", "http://localhost:8080")
        .header("content-type", "application/json")
        .body(Body::from(body.to_string()))
        .unwrap()
}

/// Adresse où rien n'écoute.
const NOWHERE: &str = "http://127.0.0.1:1";

async fn get_json(path: &str) -> Value {
    let (status, body) = call(NOWHERE, request("GET", path, Value::Null)).await;
    assert_eq!(status, 200);
    serde_json::from_str(&body).unwrap()
}

#[tokio::test]
async fn health_describes_the_service() {
    let expected = json!({
        "status": "ok",
        "service": "LUCAS Core",
        "version": env!("CARGO_PKG_VERSION"),
    });
    assert_eq!(get_json("/api/health").await, expected);
}

#[tokio::test]
async fn ready_exposes_configured_model() {
    let expected = json!({ "ready": true, "model": "modele-test" });
    assert_eq!(get_json("/api/ready").await, expected);
}

#[tokio::test]
async fn serves_the_interface() {
    let config = Config {
        model: "a".into(),
        ollama_url: NOWHERE.into(),
        data: None,
        uploads: None,
        ollama_models: None,
        voice_socket: None,
    };
    for (path, kind, marker) in [
        ("/", "text/html", "<title>LUCAS</title>"),
        ("/app.css", "text/css", ":root"),
        ("/app.js", "text/javascript", "/api/models"),
        ("/chat.js", "text/javascript", "/api/chat"),
        ("/pulls.js", "text/javascript", "pollPulls"),
        ("/vault.js", "text/javascript", "AES-GCM"),
        ("/history.js", "text/javascript", "renderHistory"),
        ("/previews.js", "text/javascript", "indexedDB"),
        ("/attachments.js", "text/javascript", "/api/files"),
        ("/markdown.js", "text/javascript", "const markdown"),
        ("/favicon.svg", "image/svg+xml", "<svg"),
        ("/companion.js", "text/javascript", "companion"),
        ("/voice.js", "text/javascript", "/api/voice"),
        ("/voiceprefs.js", "text/javascript", "lucas.voice"),
        ("/commands.js", "text/javascript", "afterWake"),
        ("/converse.js", "text/javascript", "speakReply"),
        ("/wake.js", "text/javascript", "clapDetector"),
    ] {
        let response = router(config.clone())
            .oneshot(request("GET", path, Value::Null))
            .await
            .unwrap();
        assert_eq!(response.status(), 200, "{path}");
        let header = |name: &str| response.headers()[name].to_str().unwrap().to_string();
        assert_eq!(header("content-type"), format!("{kind}; charset=utf-8"));
        assert_eq!(header("cache-control"), "no-cache");
        assert_eq!(
            header("content-security-policy"),
            "default-src 'self'; img-src 'self' blob:; media-src 'self' blob:; \
             frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
        );
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
            .await
            .unwrap();
        assert!(String::from_utf8_lossy(&bytes).contains(marker), "{path}");
    }
}

/// Statut obtenu avec ces en-têtes.
async fn guarded(method: &str, path: &str, host: Option<&str>, origin: Option<&str>) -> u16 {
    let mut builder = Request::builder()
        .method(method)
        .uri(path)
        .header("content-type", "application/json");
    if let Some(host) = host {
        builder = builder.header("host", host);
    }
    if let Some(origin) = origin {
        builder = builder.header("origin", origin);
    }
    let body = r#"{"model":"a","messages":[]}"#;
    let (status, _) = call(NOWHERE, builder.body(Body::from(body)).unwrap()).await;
    status.as_u16()
}

#[tokio::test]
async fn every_route_is_guarded() {
    for (method, path) in [
        ("GET", "/"),
        ("GET", "/app.js"),
        ("GET", "/chat.js"),
        ("GET", "/pulls.js"),
        ("GET", "/vault.js"),
        ("GET", "/history.js"),
        ("GET", "/attachments.js"),
        ("GET", "/markdown.js"),
        ("GET", "/app.css"),
        ("GET", "/favicon.svg"),
        ("GET", "/companion.js"),
        ("GET", "/voice.js"),
        ("GET", "/voiceprefs.js"),
        ("GET", "/commands.js"),
        ("GET", "/converse.js"),
        ("GET", "/wake.js"),
        ("GET", "/api/voice"),
        ("POST", "/api/voice/transcribe"),
        ("POST", "/api/voice/speak"),
        ("GET", "/api/health"),
        ("GET", "/api/ready"),
        ("GET", "/api/models"),
        ("DELETE", "/api/models"),
        ("POST", "/api/models/pull"),
        ("DELETE", "/api/models/pull"),
        ("POST", "/api/models/pause"),
        ("GET", "/api/models/pulls"),
        ("GET", "/api/instance"),
        ("GET", "/api/vault"),
        ("POST", "/api/vault/enable"),
        ("POST", "/api/vault/unlock"),
        ("POST", "/api/vault/disable"),
        ("POST", "/api/models/rename"),
        ("POST", "/api/models/import?name=a"),
        ("GET", "/api/settings"),
        ("PUT", "/api/settings"),
        ("GET", "/api/system"),
        ("POST", "/api/title"),
        ("POST", "/api/chat"),
        ("GET", "/api/chat/a"),
        ("DELETE", "/api/chat/a"),
        ("POST", "/api/files?name=a"),
    ] {
        let foreign_host = guarded(method, path, Some("evil.example"), None).await;
        assert_eq!(foreign_host, 403, "{method} {path}");
        if method != "GET" {
            let origin = Some("https://evil.example");
            let foreign_origin = guarded(method, path, Some("localhost:8080"), origin).await;
            assert_eq!(foreign_origin, 403, "{method} {path}");
        }
    }
}

#[tokio::test]
async fn accepts_only_local_hosts() {
    for host in ["localhost", "localhost:8080", "127.0.0.1:9", "[::1]:8080"] {
        let status = guarded("GET", "/api/health", Some(host), None).await;
        assert_eq!(status, 200, "{host}");
    }
    for host in [
        "localhost.attacker.test",
        "127.0.0.1.attacker.test:8080",
        "localhost:abc",
        "0.0.0.0:8080",
    ] {
        let status = guarded("GET", "/api/health", Some(host), None).await;
        assert_eq!(status, 403, "{host}");
    }
    assert_eq!(guarded("GET", "/api/health", None, None).await, 403);
}

#[tokio::test]
async fn writes_require_the_same_origin() {
    let host = Some("localhost:8080");
    for method in ["POST", "DELETE"] {
        let path = if method == "POST" {
            "/api/chat"
        } else {
            "/api/models"
        };
        // Acceptée par la garde, la requête échoue ensuite faute d'Ollama.
        for origin in [None, Some("http://localhost:8080")] {
            assert_eq!(guarded(method, path, host, origin).await, 502, "{origin:?}");
        }
        for origin in [
            "https://localhost:8080",
            "localhost:8080",
            "http://localhost:9999",
            "http://localhost:8080.attacker.test",
            "null",
        ] {
            let status = guarded(method, path, host, Some(origin)).await;
            assert_eq!(status, 403, "{method} {origin}");
        }
    }
}

#[tokio::test]
async fn explains_when_ollama_is_down() {
    let (status, body) = call(NOWHERE, request("GET", "/api/models", Value::Null)).await;
    assert_eq!(status, 502);
    assert!(body.contains("ne répond pas"));
}

async fn echo(route: &str, body: String) -> String {
    format!("{route} {body}")
}

/// Faux Ollama qui renvoie ce qu'il reçoit.
async fn fake_ollama() -> String {
    let app = Router::new()
        .route(
            "/api/tags",
            get(|| async {
                Json(json!({ "models": [{ "name": "a:1b", "size": 5, "x": 1 }, { "name": "b" }] }))
            }),
        )
        .route("/api/chat", post(|body: String| echo("chat", body)))
        .route("/api/pull", post(|body: String| echo("pull", body)))
        .route(
            "/api/delete",
            delete(|Json(body): Json<Value>| async move {
                if body["model"] == "a:1b" {
                    (StatusCode::OK, Json(json!({})))
                } else {
                    (StatusCode::NOT_FOUND, Json(json!({ "error": "inconnu" })))
                }
            }),
        )
        // La limite à tester est celle de LUCAS, pas celle du faux.
        .layer(axum::extract::DefaultBodyLimit::disable());
    serve(app).await
}

/// Sert `app` sur un port local libre et renvoie son adresse.
async fn serve(app: Router) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await });
    url
}

#[tokio::test]
async fn lists_models_with_default() {
    let url = fake_ollama().await;
    let (status, body) = call(&url, request("GET", "/api/models", Value::Null)).await;
    assert_eq!(status, 200);
    let expected = json!({
        "models": [{ "name": "a:1b", "size": 5 }, { "name": "b", "size": 0 }],
        "default": "modele-test",
        "remote": [],
        "unreachable": [],
    });
    assert_eq!(serde_json::from_str::<Value>(&body).unwrap(), expected);
}

#[tokio::test]
async fn forwards_chat_and_pull() {
    let url = fake_ollama().await;
    let chat = json!({ "model": "a:1b", "messages": [
        { "role": "user", "content": "salut" },
        { "role": "assistant", "content": "bonjour" },
        { "role": "user", "content": "encore" },
    ] });
    for (path, route, sent) in [
        ("/api/chat", "chat", chat),
        ("/api/models/pull", "pull", json!({ "model": "b" })),
    ] {
        let config = Config {
            model: "a".into(),
            ollama_url: url.clone(),
            data: None,
            uploads: None,
            ollama_models: None,
            voice_socket: None,
        };
        let response = router(config)
            .oneshot(request("POST", path, sent.clone()))
            .await
            .unwrap();
        assert_eq!(response.status(), 200, "{path}");
        assert_eq!(response.headers()["content-type"], "application/x-ndjson");
        let bytes = axum::body::to_bytes(response.into_body(), 4096)
            .await
            .unwrap();
        let text = String::from_utf8_lossy(&bytes);
        let (reached, body) = text.split_once(' ').unwrap();
        assert_eq!(reached, route, "{path}");
        let mut received = serde_json::from_str::<Value>(body).unwrap();
        // La conversation arrive précédée du caractère de LUCAS, et de lui seul.
        if let Some(messages) = received.get_mut("messages").and_then(Value::as_array_mut) {
            let system = messages.remove(0);
            assert_eq!(system["role"], "system");
            assert_eq!(system["content"], persona::PERSONA);
        }
        assert_eq!(received, sent, "{path}");
    }
}

/// Faux Ollama défaillant : réponse illisible, ou erreur sans message.
#[tokio::test]
async fn reports_a_misbehaving_ollama() {
    let app = Router::new()
        .route("/api/tags", get(|| async { "pas du JSON" }))
        .route(
            "/api/chat",
            post(|| async { StatusCode::INTERNAL_SERVER_ERROR }),
        );
    let url = serve(app).await;

    let (status, _) = call(&url, request("GET", "/api/models", Value::Null)).await;
    assert_eq!(status, 502);

    let chat = json!({ "model": "a", "messages": [] });
    let (status, body) = call(&url, request("POST", "/api/chat", chat)).await;
    assert_eq!(status, 500);
    assert!(body.contains("Ollama a répondu 500"), "{body}");
}

#[tokio::test]
async fn explains_an_engine_killed_for_memory() {
    let killed = json!({ "error": "llama-server process has terminated: signal: killed" });
    let app = Router::new().route(
        "/api/chat",
        post(move || async move { (StatusCode::INTERNAL_SERVER_ERROR, Json(killed)) }),
    );
    let url = serve(app).await;
    let chat = json!({ "model": "a", "messages": [] });
    let (status, body) = call(&url, request("POST", "/api/chat", chat)).await;
    assert_eq!(status, 500);
    assert!(body.contains("réduisez le « Contexte »"), "{body}");
}

#[tokio::test]
async fn removes_a_model_and_reports_errors() {
    let url = fake_ollama().await;
    let remove = |name: &str| request("DELETE", "/api/models", json!({ "model": name }));
    assert_eq!(call(&url, remove("a:1b")).await.0, 204);
    let (status, body) = call(&url, remove("z")).await;
    assert_eq!(status, 404);
    assert_eq!(body, r#"{"error":"inconnu"}"#);
}

#[tokio::test]
async fn limits_the_size_of_a_conversation() {
    let url = fake_ollama().await;
    for (megabytes, expected) in [(31, 200), (33, 413)] {
        let content = "a".repeat(megabytes * 1024 * 1024);
        let chat = json!({ "model": "a", "messages": [{ "role": "user", "content": content }] });
        let config = Config {
            model: "a".into(),
            ollama_url: url.clone(),
            data: None,
            uploads: None,
            ollama_models: None,
            voice_socket: None,
        };
        let response = router(config)
            .oneshot(request("POST", "/api/chat", chat))
            .await
            .unwrap();
        assert_eq!(response.status(), expected, "{megabytes} Mo");
    }
}

fn temporary_data(name: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("lucas-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// Application de test dont les réglages persistent dans `data`.
fn app_with(ollama_url: &str, data: Option<std::path::PathBuf>) -> Router {
    router(Config {
        model: "a".into(),
        ollama_url: ollama_url.into(),
        data,
        uploads: None,
        ollama_models: None,
        voice_socket: None,
    })
}

async fn run(app: &Router, request: Request<Body>) -> (StatusCode, String) {
    // Un défaut doit faire échouer le test, pas le bloquer.
    let answer = async {
        let response = app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
            .await
            .unwrap();
        (status, String::from_utf8(bytes.to_vec()).unwrap())
    };
    tokio::time::timeout(std::time::Duration::from_secs(10), answer)
        .await
        .expect("pas de réponse")
}

/// Fausse API compatible OpenAI, qui note ce qu'elle reçoit.
async fn fake_api() -> (String, Arc<Mutex<Vec<(String, String)>>>) {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let log = seen.clone();
    let app = Router::new()
        .route(
            "/models",
            get(|| async { Json(json!({ "data": [{ "id": "grand:v2" }] })) }),
        )
        .route(
            "/chat/completions",
            post(
                move |headers: axum::http::HeaderMap, body: String| async move {
                    let auth = headers
                        .get("authorization")
                        .map(|v| v.to_str().unwrap().to_string())
                        .unwrap_or_default();
                    log.lock().unwrap().push((auth, body));
                    "data: {\"choices\":[{\"delta\":{\"content\":\"sal\"}}]}\n\n\
                 data: {\"choices\":[{\"delta\":{\"content\":\"ut\"}}]}\n\ndata: [DONE]\n\n"
                },
            ),
        );
    (serve(app).await, seen)
}

#[tokio::test]
async fn uses_an_external_api_without_exposing_its_key() {
    let (api, seen) = fake_api().await;
    let data = temporary_data("api");
    let app = app_with(NOWHERE, Some(data.clone()));
    let settings = |url: &str, key: &str| {
        json!({ "system_prompt": "Sois bref.", "temperature": 0.5,
                "providers": [{ "name": "perso", "url": url, "key": key }] })
    };
    let put = |body: Value| request("PUT", "/api/settings", body);

    let (status, text) = run(&app, put(settings(&api, "secret-123"))).await;
    assert_eq!(status, 200);
    assert!(!text.contains("secret-123"), "{text}");
    assert!(text.contains("\"has_key\":true"), "{text}");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(data.join("settings.json"))
            .unwrap()
            .permissions();
        assert_eq!(mode.mode() & 0o777, 0o600);
    }

    // Ollama est arrêté : les modèles de l'API restent proposés.
    let (_, models) = run(&app, request("GET", "/api/models", Value::Null)).await;
    assert!(models.contains("@api:perso:grand:v2"), "{models}");

    let chat = json!({ "model": "@api:perso:grand:v2",
                       "messages": [{ "role": "user", "content": "hello" }] });
    let (_, answer) = run(&app, request("POST", "/api/chat", chat.clone())).await;
    assert_eq!(
        answer,
        "{\"message\":{\"content\":\"sal\"}}\n{\"message\":{\"content\":\"ut\"}}\n{\"done\":true}\n"
    );
    let (auth, body) = seen.lock().unwrap()[0].clone();
    assert_eq!(auth, "Bearer secret-123");
    let body: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(body["model"], "grand:v2");
    assert_eq!(body["temperature"], 0.5);
    assert_eq!(body["messages"][0]["role"], "system");
    let expected = format!(
        "{}\n\nPréférences de la personne, prioritaires sur ton style :\nSois bref.",
        persona::PERSONA
    );
    assert_eq!(body["messages"][0]["content"], expected);
    assert_eq!(body["messages"].as_array().unwrap().len(), 2);

    // Clé non ressaisie : conservée après redémarrage pour la même adresse...
    let app = app_with(NOWHERE, Some(data.clone()));
    let (_, kept) = run(&app, put(settings(&api, ""))).await;
    assert!(kept.contains("\"has_key\":true"), "{kept}");
    // ... mais jamais reportée vers une autre.
    let (_, moved) = run(&app, put(settings("http://ailleurs.invalid", ""))).await;
    assert!(moved.contains("\"has_key\":false"), "{moved}");
    std::fs::remove_dir_all(data).unwrap();
}

#[tokio::test]
async fn refuses_invalid_settings() {
    let app = app_with(NOWHERE, None);
    let provider = |name: &str, url: &str| json!({ "name": name, "url": url });
    for body in [
        json!({ "temperature": 3 }),
        json!({ "context": 10 }),
        json!({ "providers": [provider("a:b", "http://x")] }),
        json!({ "providers": [provider("a", "file:///etc/passwd")] }),
        json!({ "providers": [provider("a", "https://moi:secret@hote/v1")] }),
        json!({ "providers": [{ "name": "a", "url": "http://api.exemple.test", "key": "k" }] }),
        json!({ "providers": [provider("a", "http://x"), provider("a", "http://y")] }),
    ] {
        let (status, _) = run(&app, request("PUT", "/api/settings", body.clone())).await;
        assert_eq!(status, 400, "{body}");
    }
}

#[tokio::test]
async fn applies_settings_to_local_models() {
    let url = fake_ollama().await;
    let app = app_with(&url, None);
    let body = json!({ "temperature": 0.2, "context": 4096 });
    run(&app, request("PUT", "/api/settings", body)).await;
    let chat = json!({ "model": "a:1b", "messages": [] });
    let (_, text) = run(&app, request("POST", "/api/chat", chat)).await;
    let sent: Value = serde_json::from_str(text.split_once(' ').unwrap().1).unwrap();
    assert_eq!(
        sent["options"],
        json!({ "temperature": 0.2, "num_ctx": 4096 })
    );
}

#[tokio::test]
async fn imports_a_gguf_file() {
    let calls = Arc::new(Mutex::new(Vec::new()));
    let (blobs, creations) = (calls.clone(), calls.clone());
    let ollama =
        Router::new()
            .route(
                "/api/tags",
                get(|| async { Json(json!({ "models": [{ "name": "pris" }] })) }),
            )
            .route(
                "/api/blobs/{digest}",
                post(
                    move |axum::extract::Path(digest): axum::extract::Path<String>,
                          body: String| async move {
                        blobs.lock().unwrap().push(format!("{digest} {body}"));
                    },
                ),
            )
            .route(
                "/api/create",
                post(move |Json(body): Json<Value>| async move {
                    creations.lock().unwrap().push(body.to_string());
                    Json(json!({ "status": "success" }))
                }),
            );
    let url = serve(ollama).await;
    let data = temporary_data("import");
    let app = app_with(&url, Some(data.clone()));
    let import = |name: &str, content: &'static str| {
        Request::post(format!("/api/models/import?name={name}"))
            .header("host", "localhost:8080")
            .header("content-type", "application/octet-stream")
            .body(Body::from(content))
            .unwrap()
    };

    assert_eq!(run(&app, import("pris", "GGUF")).await.0, 409);
    assert_eq!(run(&app, import("a/b", "GGUF")).await.0, 400);
    assert_eq!(run(&app, import("neuf", "PAS un modele")).await.0, 400);
    assert!(calls.lock().unwrap().is_empty());

    assert_eq!(run(&app, import("neuf", "GGUFdata")).await.0, 204);
    let calls = calls.lock().unwrap();
    assert!(calls[0].starts_with("sha256:"), "{}", calls[0]);
    assert!(calls[0].ends_with(" GGUFdata"));
    let digest = calls[0].split(' ').next().unwrap();
    assert!(calls[1].contains(digest) && calls[1].contains("neuf"));
    // Aucun fichier temporaire ne reste.
    assert_eq!(std::fs::read_dir(&data).unwrap().count(), 0);
    std::fs::remove_dir_all(data).unwrap();
}

#[tokio::test]
async fn settings_limits_are_exact() {
    let app = app_with(NOWHERE, None);
    let named = |name: &str| json!({ "providers": [{ "name": name, "url": "https://x.test/v1" }] });
    let accepted = [
        json!({ "temperature": 0, "context": 512 }),
        json!({ "temperature": 2, "context": 1_000_000 }),
        named("a-b_c"),
        named(&"a".repeat(40)),
    ];
    let refused = [
        json!({ "temperature": -0.1 }),
        json!({ "temperature": 2.1 }),
        json!({ "context": 511 }),
        json!({ "context": 1_000_001 }),
        named(""),
        named(&"a".repeat(41)),
    ];
    for (bodies, expected) in [(&accepted[..], 200), (&refused[..], 400)] {
        for body in bodies {
            let (status, _) = run(&app, request("PUT", "/api/settings", body.clone())).await;
            assert_eq!(status, expected, "{body}");
        }
    }
}

#[tokio::test]
async fn returns_the_saved_settings_exactly() {
    let app = app_with(NOWHERE, None);
    let body = json!({
        "system_prompt": "Bref.", "temperature": 0.5, "context": 2048,
        "providers": [{ "name": "a", "url": " https://x.test/v1/ " }],
    });
    run(&app, request("PUT", "/api/settings", body)).await;
    let (_, text) = run(&app, request("GET", "/api/settings", Value::Null)).await;
    let expected = json!({
        "system_prompt": "Bref.", "temperature": 0.5, "context": 2048,
        "providers": [{ "name": "a", "url": "https://x.test/v1", "has_key": false }],
    });
    assert_eq!(serde_json::from_str::<Value>(&text).unwrap(), expected);
}

/// Renommer ne touche pas à Ollama : seuls la liste et la suppression y vont.
#[tokio::test]
async fn a_rename_only_changes_the_displayed_name() {
    let ollama = Router::new()
        .route(
            "/api/tags",
            get(|| async { Json(json!({ "models": [{ "name": "a:1b" }] })) }),
        )
        .route("/api/delete", delete(|| async {}));
    let url = serve(ollama).await;
    let data = temporary_data("alias");
    // Chaque appel repart d'une application neuve, comme après un redémarrage.
    let send = |method: &'static str, path: &'static str, body: Value| {
        let app = app_with(&url, Some(data.clone()));
        async move { run(&app, request(method, path, body)).await }
    };
    let rename = |name: &str| {
        let body = json!({ "model": "a:1b", "name": name });
        send("POST", "/api/models/rename", body)
    };
    let listed = || async {
        let (_, text) = send("GET", "/api/models", Value::Null).await;
        let model = serde_json::from_str::<Value>(&text).unwrap()["models"][0].clone();
        (model["name"].clone(), model["alias"].clone())
    };

    assert_eq!(rename("  Jarvis, l'assistant ").await.0, 204);
    assert_eq!(
        listed().await,
        (json!("a:1b"), json!("Jarvis, l'assistant"))
    );

    for refused in ["a".repeat(41), "a\nb".into()] {
        assert_eq!(rename(&refused).await.0, 400, "{refused:?}");
    }
    assert_eq!(listed().await.1, "Jarvis, l'assistant");
    assert_eq!(rename(&"é".repeat(40)).await.0, 204);

    // Champ vide ou nom du modèle : retour au nom d'origine.
    for own in ["", "A:1B"] {
        rename("Jarvis").await;
        assert_eq!(rename(own).await.0, 204);
        assert_eq!(listed().await.1, Value::Null, "{own:?}");
    }

    rename("Jarvis").await;
    send("DELETE", "/api/models", json!({ "model": "a:1b" })).await;
    assert_eq!(listed().await.1, Value::Null);
    std::fs::remove_dir_all(data).unwrap();
}

#[tokio::test]
async fn writes_a_title_with_the_chosen_model() {
    let seen = Arc::new(Mutex::new(Value::Null));
    let log = seen.clone();
    let ollama = Router::new().route(
        "/api/chat",
        post(move |Json(body): Json<Value>| async move {
            *log.lock().unwrap() = body;
            Json(json!({ "message": { "content": "\"Crêpes bretonnes.\"" } }))
        }),
    );
    let url = serve(ollama).await;
    let body = json!({ "model": "a:1b", "message": "x".repeat(5000) });
    let (status, text) = call(&url, request("POST", "/api/title", body)).await;
    assert_eq!(status, 200);
    assert_eq!(text, r#"{"title":"Crêpes bretonnes"}"#);
    let sent = seen.lock().unwrap().clone();
    assert_eq!(sent["model"], "a:1b");
    assert_eq!(sent["stream"], false);
    assert_eq!(sent["messages"][1]["content"].as_str().unwrap().len(), 2000);
}

/// Faux Ollama qui écrit un premier morceau, puis attend qu'on le libère.
async fn slow_ollama() -> (String, Arc<tokio::sync::Notify>, Arc<Mutex<Vec<Value>>>) {
    let release = Arc::new(tokio::sync::Notify::new());
    let seen = Arc::new(Mutex::new(Vec::new()));
    let (gate, log) = (release.clone(), seen.clone());
    let app = Router::new().route(
        "/api/chat",
        post(move |Json(body): Json<Value>| async move {
            log.lock().unwrap().push(body);
            let parts = futures_util::stream::unfold(0, move |step| {
                let gate = gate.clone();
                async move {
                    let part = match step {
                        0 => "{\"message\":{\"content\":\"un\"}}\n",
                        1 => {
                            gate.notified().await;
                            "{\"message\":{\"content\":\"deux\"},\"done\":true}\n"
                        }
                        _ => return None,
                    };
                    Some((Ok::<_, std::convert::Infallible>(part), step + 1))
                }
            });
            Body::from_stream(parts)
        }),
    );
    (serve(app).await, release, seen)
}

const FIRST: &str = "{\"message\":{\"content\":\"un\"}}\n";
const SECOND: &str = "{\"message\":{\"content\":\"deux\"},\"done\":true}\n";

fn detached(id: &str) -> Request<Body> {
    let body =
        json!({ "id": id, "model": "a", "messages": [{ "role": "user", "content": "salut" }] });
    request("POST", "/api/chat", body)
}

/// Lit le corps jusqu'à y trouver `until`.
async fn read_until(body: &mut Body, until: &str) -> String {
    use http_body_util::BodyExt;
    let mut text = String::new();
    while !text.contains(until) {
        let frame = tokio::time::timeout(std::time::Duration::from_secs(5), body.frame()).await;
        let frame = frame.expect("rien reçu").expect("flux terminé").unwrap();
        text += &String::from_utf8_lossy(frame.data_ref().unwrap());
    }
    text
}

#[tokio::test]
async fn keeps_writing_after_the_page_leaves() {
    let (url, release, seen) = slow_ollama().await;
    let app = app_with(&url, None);
    let mut body = app
        .clone()
        .oneshot(detached("r1"))
        .await
        .unwrap()
        .into_body();
    assert_eq!(read_until(&mut body, "un").await, FIRST);
    // La page est rechargée : sa connexion disparaît en pleine réponse.
    drop(body);
    release.notify_one();
    let follow = || request("GET", "/api/chat/r1", Value::Null);
    let (status, text) = run(&app, follow()).await;
    assert_eq!(status, 200);
    assert_eq!(text, format!("{FIRST}{SECOND}"));
    // Relue autant qu'on veut, et jamais redemandée au modèle.
    assert_eq!(run(&app, detached("r1")).await.1, text);
    assert_eq!(run(&app, follow()).await.1, text);
    assert_eq!(seen.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn cancels_a_detached_answer() {
    let (url, release, _) = slow_ollama().await;
    let app = app_with(&url, None);
    let mut body = app
        .clone()
        .oneshot(detached("r2"))
        .await
        .unwrap()
        .into_body();
    read_until(&mut body, "un").await;
    let cancel = request("DELETE", "/api/chat/r2", Value::Null);
    assert_eq!(run(&app, cancel).await.0, 204);
    assert_eq!(
        read_until(&mut body, "cancelled").await,
        "{\"cancelled\":true}\n"
    );
    // Le modèle n'est plus écouté : sa connexion est fermée.
    let dropped = async {
        while Arc::strong_count(&release) > 2 {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    };
    tokio::time::timeout(std::time::Duration::from_secs(5), dropped)
        .await
        .expect("le modèle est encore sollicité");
    let (_, text) = run(&app, request("GET", "/api/chat/r2", Value::Null)).await;
    assert_eq!(text, format!("{FIRST}{{\"cancelled\":true}}\n"));
}

#[tokio::test]
async fn reports_failures_of_detached_answers() {
    let app = app_with(NOWHERE, None);
    let (status, text) = run(&app, detached("r3")).await;
    assert_eq!(status, 200);
    assert!(
        text.contains("\"error\"") && text.contains("ne répond pas"),
        "{text}"
    );
    assert_eq!(run(&app, detached("../x")).await.0, 400);
    for method in ["GET", "DELETE"] {
        let unknown = request(method, "/api/chat/inconnu", Value::Null);
        assert_eq!(run(&app, unknown).await.0, 404, "{method}");
    }
}

#[tokio::test]
async fn compacts_without_the_persona() {
    let (url, release, seen) = slow_ollama().await;
    release.notify_one();
    let app = app_with(&url, None);
    run(
        &app,
        request(
            "PUT",
            "/api/settings",
            json!({ "system_prompt": "Sois X." }),
        ),
    )
    .await;
    let body = json!({ "model": "a", "compact": true, "messages": [
        { "role": "user", "content": "Je m'appelle Zoé." },
        { "role": "assistant", "content": "Enchanté." },
        { "role": "system", "content": "Note." },
        { "role": "user", "content": "é".repeat(30_000) },
    ] });
    let (status, _) = run(&app, request("POST", "/api/chat", body)).await;
    assert_eq!(status, 200);
    let sent = seen.lock().unwrap()[0].clone();
    let system = sent["messages"][0]["content"].as_str().unwrap();
    assert!(system.starts_with("Tu résumes"), "{system}");
    assert!(!system.contains("Sois X"));
    assert_eq!(sent["messages"].as_array().unwrap().len(), 2);
    let transcript = sent["messages"][1]["content"].as_str().unwrap();
    assert!(transcript.starts_with("Personne : Je m'appelle Zoé.\n\nLUCAS : Enchanté."));
    assert!(transcript.contains("\n\nContexte : Note.\n\n"));
    assert!(transcript.ends_with("\n\nRésume la conversation ci-dessus."));
    // La fenêtre s'agrandit pour tout relire.
    assert_eq!(sent["options"]["num_ctx"], transcript.len() / 3 + 1024);
    assert_eq!(sent["options"]["temperature"], 0.2);

    // Trop longue pour être relue en entier : refusée, jamais tronquée.
    let long = json!({ "model": "a", "compact": true,
                       "messages": [{ "role": "user", "content": "x".repeat(200_000) }] });
    let (status, _) = run(&app, request("POST", "/api/chat", long)).await;
    assert_eq!(status, 413);
    assert_eq!(seen.lock().unwrap().len(), 1);
}

fn upload(name: &str, content: &'static str) -> Request<Body> {
    Request::post(format!("/api/files?name={name}"))
        .header("host", "localhost:8080")
        .header("content-type", "application/octet-stream")
        .body(Body::from(content))
        .unwrap()
}

fn app_with_uploads(uploads: std::path::PathBuf) -> Router {
    router(Config {
        model: "a".into(),
        ollama_url: NOWHERE.into(),
        data: None,
        uploads: Some(uploads),
        ollama_models: None,
        voice_socket: None,
    })
}

#[tokio::test]
async fn refuses_files_without_a_sandbox() {
    assert_eq!(run(&app_with(NOWHERE, None), upload("a", "x")).await.0, 503);
    // Dossier partagé présent, mais personne derrière.
    let uploads = temporary_data("seul");
    let (status, body) = run(&app_with_uploads(uploads.clone()), upload("a", "x")).await;
    assert_eq!(status, 503);
    assert!(body.contains("bac à sable"), "{body}");
    assert_eq!(std::fs::read_dir(&uploads).unwrap().count(), 0);
    std::fs::remove_dir_all(uploads).unwrap();
}

#[tokio::test]
async fn returns_the_sandbox_report_and_removes_the_file() {
    let uploads = temporary_data("examen");
    std::fs::create_dir_all(uploads.join("job-oublie")).unwrap();
    let app = app_with_uploads(uploads.clone());
    // Les restes d'un arrêt brutal sont effacés au démarrage.
    assert!(!uploads.join("job-oublie").exists());
    let directory = uploads.clone();
    std::thread::spawn(move || lucas_core::run_sandbox(&directory));
    while !uploads.join("alive").exists() {
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    let (status, body) = run(&app, upload("notes.txt", "à lire\n")).await;
    assert_eq!(status, 200, "{body}");
    let report: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(report["kind"], "fichier texte");
    assert_eq!(report["excerpt"], "à lire\n");
    assert_eq!(report["size"], 8);
    let left: Vec<_> = std::fs::read_dir(&uploads)
        .unwrap()
        .map(|e| e.unwrap().file_name())
        .collect();
    assert_eq!(left, ["alive"]);
}

/// Faux Ollama dont les capacités dépendent du nom du modèle.
async fn capable_ollama() -> (String, Arc<Mutex<Vec<Value>>>) {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let log = seen.clone();
    let app = Router::new()
        .route(
            "/api/show",
            post(|Json(body): Json<Value>| async move {
                let model = body["model"].as_str().unwrap_or_default();
                let known: Vec<&str> = model.split('-').collect();
                Json(json!({ "capabilities": known }))
            }),
        )
        .route(
            "/api/chat",
            post(move |Json(body): Json<Value>| async move {
                log.lock().unwrap().push(body);
                "{\"done\":true}\n"
            }),
        );
    (serve(app).await, seen)
}

fn pictured(model: &str) -> Request<Body> {
    let body = json!({ "model": model, "messages": [
        { "role": "user", "content": "vois", "images": ["QUJD", "REVG"] },
        { "role": "user", "content": "texte" },
    ] });
    request("POST", "/api/chat", body)
}

#[tokio::test]
async fn images_only_reach_models_that_see_them() {
    let (url, seen) = capable_ollama().await;
    let (_, answer) = call(&url, pictured("vision")).await;
    assert_eq!(answer, "{\"done\":true}\n");
    let sent = seen.lock().unwrap().pop().unwrap();
    assert_eq!(sent["messages"][1]["images"], json!(["QUJD", "REVG"]));
    assert_eq!(sent["messages"][1]["content"], "vois");
    assert!(sent.get("think").is_none());

    let (_, answer) = call(&url, pictured("completion")).await;
    let first: Value = serde_json::from_str(answer.lines().next().unwrap()).unwrap();
    assert!(first["info"].as_str().unwrap().contains("ne voit pas"));
    assert!(answer.ends_with("{\"done\":true}\n"), "{answer}");
    let sent = seen.lock().unwrap().pop().unwrap();
    assert!(sent["messages"][1].get("images").is_none());
    let content = sent["messages"][1]["content"].as_str().unwrap();
    assert!(content.starts_with("vois\n\n"), "{content}");
    assert!(content.contains("ne peux pas voir"), "{content}");
    // Un message sans image n'est pas touché.
    assert_eq!(sent["messages"][2]["content"], "texte");
}

#[tokio::test]
async fn asks_thinking_models_to_show_their_reasoning() {
    let (url, seen) = capable_ollama().await;
    let chat = json!({ "model": "thinking", "messages": [] });
    call(&url, request("POST", "/api/chat", chat)).await;
    assert_eq!(seen.lock().unwrap().pop().unwrap()["think"], true);
}

#[tokio::test]
async fn titles_keep_the_chat_window_so_ollama_does_not_reload() {
    let (url, seen) = capable_ollama().await;
    let app = app_with(&url, None);
    let settings = json!({ "system_prompt": "", "context": 8192, "providers": [] });
    let (status, _) = run(&app, request("PUT", "/api/settings", settings)).await;
    assert_eq!(status, 200);
    let body = json!({ "model": "a", "message": "salut" });
    run(&app, request("POST", "/api/title", body)).await;
    let sent = seen.lock().unwrap().pop().unwrap();
    assert_eq!(sent["options"]["num_ctx"], 8192);
    assert_eq!(sent["think"], false);

    let app = app_with(&url, None);
    let body = json!({ "model": "a", "message": "salut" });
    run(&app, request("POST", "/api/title", body)).await;
    let sent = seen.lock().unwrap().pop().unwrap();
    assert!(sent["options"].get("num_ctx").is_none());
}

#[tokio::test]
async fn an_external_api_without_vision_gets_the_text_alone() {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let log = seen.clone();
    let api = Router::new().route(
        "/chat/completions",
        post(move |Json(body): Json<Value>| async move {
            let pictured = body["messages"].to_string().contains("image_url");
            log.lock().unwrap().push(body);
            if pictured {
                (StatusCode::BAD_REQUEST, "")
            } else {
                (StatusCode::OK, "data: [DONE]\n\n")
            }
        }),
    );
    let url = serve(api).await;
    let app = app_with(NOWHERE, None);
    let settings = json!({ "system_prompt": "",
                           "providers": [{ "name": "p", "url": url, "key": "" }] });
    run(&app, request("PUT", "/api/settings", settings)).await;
    let (status, answer) = run(&app, pictured("@api:p:m")).await;
    assert_eq!(status, 200);
    let first: Value = serde_json::from_str(answer.lines().next().unwrap()).unwrap();
    assert!(first["info"].as_str().unwrap().contains("ne voit pas"));
    assert!(answer.ends_with("\n{\"done\":true}\n"), "{answer}");
    let seen = seen.lock().unwrap();
    assert_eq!(seen.len(), 2);
    assert_eq!(
        seen[0]["messages"][1]["content"],
        json!([
            { "type": "text", "text": "vois" },
            { "type": "image_url", "image_url": { "url": "data:image/jpeg;base64,QUJD" } },
            { "type": "image_url", "image_url": { "url": "data:image/jpeg;base64,REVG" } },
        ])
    );
    let retried = seen[1]["messages"][1]["content"].as_str().unwrap();
    assert!(retried.starts_with("vois\n\n"), "{retried}");
    assert!(retried.contains("ne peux pas voir"), "{retried}");
    assert_eq!(seen[1]["messages"][2]["content"], "texte");
    // Seul le contenu illustré change : les rôles et la consigne restent.
    assert_eq!(seen[1]["messages"][0], seen[0]["messages"][0]);
    assert_eq!(seen[1]["messages"][1]["role"], "user");
    assert_eq!(seen[1]["messages"].as_array().unwrap().len(), 3);
}

#[tokio::test]
async fn an_external_api_is_asked_again_only_when_it_refuses_images() {
    for (code, pictured_chat, requests, expected) in [
        (200, true, 1, 200),
        (500, true, 1, 502),
        (401, true, 1, 502),
        (400, false, 1, 502),
        (415, true, 2, 502),
        (422, true, 2, 502),
    ] {
        let count = Arc::new(Mutex::new(0));
        let log = count.clone();
        let api = Router::new().route(
            "/chat/completions",
            post(move || async move {
                *log.lock().unwrap() += 1;
                (StatusCode::from_u16(code).unwrap(), "data: [DONE]\n\n")
            }),
        );
        let url = serve(api).await;
        let app = app_with(NOWHERE, None);
        let settings = json!({ "system_prompt": "",
                               "providers": [{ "name": "p", "url": url, "key": "" }] });
        run(&app, request("PUT", "/api/settings", settings)).await;
        let chat = if pictured_chat {
            pictured("@api:p:m")
        } else {
            let body = json!({ "model": "@api:p:m", "messages": [] });
            request("POST", "/api/chat", body)
        };
        let (status, answer) = run(&app, chat).await;
        assert_eq!(status, expected, "{code} {answer}");
        assert_eq!(*count.lock().unwrap(), requests, "{code}");
        if code == 200 {
            assert_eq!(answer, "{\"done\":true}\n");
        }
    }
}

/// Un modèle qui réfléchit envoie sa réflexion à part, ligne après ligne, sans rien ajouter.
#[tokio::test]
async fn native_thinking_is_relayed_as_it_arrives() {
    let parts = "{\"message\":{\"content\":\"\",\"thinking\":\"je \"}}\n\
        {\"message\":{\"content\":\"\",\"thinking\":\"pense\"}}\n\
        {\"message\":{\"content\":\"oui\"},\"done\":true}\n";
    let (url, seen) = capable_ollama_with(parts).await;
    let chat = json!({ "model": "thinking", "messages": [{ "role": "user", "content": "salut" }] });
    let (status, answer) = call(&url, request("POST", "/api/chat", chat)).await;
    assert_eq!(status, 200);
    assert_eq!(answer, parts);
    assert_eq!(seen.lock().unwrap().len(), 1);
}

/// Un modèle sans réflexion native ne reçoit qu'une seule demande, sans consigne ajoutée.
#[tokio::test]
async fn models_without_reasoning_get_one_plain_request() {
    let (url, seen) = capable_ollama_with("{\"done\":true}\n").await;
    let chat =
        json!({ "model": "completion", "messages": [{ "role": "user", "content": "salut" }] });
    call(&url, request("POST", "/api/chat", chat)).await;
    let sent = seen.lock().unwrap();
    assert_eq!(sent.len(), 1);
    assert!(sent[0].get("think").is_none());
    assert_eq!(sent[0]["messages"].as_array().unwrap().len(), 2);
    assert_eq!(sent[0]["messages"][1]["content"], "salut");
}

/// Faux Ollama dont la réponse est fixe, et dont le modèle ne dit pas réfléchir.
async fn capable_ollama_with(answer: &'static str) -> (String, Arc<Mutex<Vec<Value>>>) {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let log = seen.clone();
    let app = Router::new()
        .route(
            "/api/show",
            post(|Json(body): Json<Value>| async move {
                let model = body["model"].as_str().unwrap_or_default();
                let known: Vec<&str> = model.split('-').collect();
                Json(json!({ "capabilities": known }))
            }),
        )
        .route(
            "/api/chat",
            post(move |Json(body): Json<Value>| async move {
                log.lock().unwrap().push(body);
                answer
            }),
        );
    (serve(app).await, seen)
}

/// Faux Ollama dont le téléchargement annonce `digests` puis ne finit jamais.
async fn endless_pull(digests: Vec<String>) -> String {
    let lines: String = digests
        .iter()
        .map(|d| format!("{}\n", json!({ "status": "pulling", "digest": d })))
        .collect();
    serve(Router::new().route(
        "/api/pull",
        post(move || async move {
            let first = futures_util::stream::iter([Ok::<_, std::io::Error>(lines)]);
            Body::from_stream(first.chain(futures_util::stream::pending()))
        }),
    ))
    .await
}

/// Lance un téléchargement et attend sa première ligne.
async fn started_pull(app: &Router) -> axum::body::BodyDataStream {
    let pull = request("POST", "/api/models/pull", json!({ "model": "b" }));
    let response = app.clone().oneshot(pull).await.unwrap();
    assert_eq!(response.status(), 200);
    let mut body = response.into_body().into_data_stream();
    body.next().await.unwrap().unwrap();
    body
}

#[tokio::test]
async fn stopping_a_download_removes_only_its_own_files() {
    let digest = |c: &str| format!("sha256:{}", c.repeat(64));
    let url = endless_pull(vec![digest("a"), digest("b"), "sha256:../x".into()]).await;
    let models = temporary_data("pull");
    let blobs = models.join("blobs");
    std::fs::create_dir_all(&blobs).unwrap();
    let manifests = models.join("manifests/registry/library/autre");
    std::fs::create_dir_all(&manifests).unwrap();
    // `b` sert déjà à un modèle installé ; `c` n'est pas de ce téléchargement.
    std::fs::write(
        manifests.join("1b"),
        json!({ "digest": digest("b") }).to_string(),
    )
    .unwrap();
    let blob = |c: &str, suffix: &str| blobs.join(format!("sha256-{}{suffix}", c.repeat(64)));
    let gone = [
        blob("a", ""),
        blob("a", "-partial"),
        blob("a", "-partial-0"),
    ];
    let kept = [blob("b", ""), blob("c", "-partial")];
    for path in gone.iter().chain(&kept) {
        std::fs::write(path, "x").unwrap();
    }
    let app = router(Config {
        model: "a".into(),
        ollama_url: url,
        data: None,
        uploads: None,
        ollama_models: Some(models.clone()),
        voice_socket: None,
    });
    let mut body = started_pull(&app).await;
    let stop = || request("DELETE", "/api/models/pull", json!({ "model": "B:latest" }));
    let (status, answer) = run(&app, stop()).await;
    assert_eq!(status, StatusCode::OK);
    // Chaque fichier effacé est annoncé, avec l'avancement jusqu'à la fin.
    assert!(answer.contains(r#""status":"suppression""#), "{answer}");
    assert_eq!(removed_of(&answer), true);
    // Le flux de la page se termine, et le nom redevient libre.
    assert!(body.next().await.is_none());
    for path in &gone {
        assert!(!path.exists(), "{path:?}");
    }
    for path in &kept {
        assert!(path.exists(), "{path:?}");
    }
    assert_eq!(run(&app, stop()).await.0, StatusCode::NOT_FOUND);
    let _again = started_pull(&app).await;
    let _ = std::fs::remove_dir_all(models);
}

#[tokio::test]
async fn says_when_a_stopped_download_leaves_its_files() {
    let url = endless_pull(vec![format!("sha256:{}", "a".repeat(64))]).await;
    let app = app_with(&url, None);
    let _body = started_pull(&app).await;
    let stop = request("DELETE", "/api/models/pull", json!({ "model": "b" }));
    assert_eq!(removed_of(&run(&app, stop).await.1), false);
}

#[tokio::test]
async fn downloads_several_models_at_once() {
    let url = endless_pull(vec![format!("sha256:{}", "a".repeat(64))]).await;
    let app = app_with(&url, None);
    let _first = started_pull(&app).await;
    let second = request("POST", "/api/models/pull", json!({ "model": "c" }));
    let response = app.clone().oneshot(second).await.unwrap();
    assert_eq!(response.status(), 200);
    // Arrêter l'un ne touche pas à l'autre.
    let stop_b = request("DELETE", "/api/models/pull", json!({ "model": "b" }));
    assert_eq!(removed_of(&run(&app, stop_b).await.1), false);
    let stop_c = request("DELETE", "/api/models/pull", json!({ "model": "c" }));
    assert_eq!(removed_of(&run(&app, stop_c).await.1), false);
}

#[tokio::test]
async fn pausing_keeps_files_until_stopped() {
    let url = endless_pull(vec![format!("sha256:{}", "a".repeat(64))]).await;
    let models = temporary_data("pause");
    let blobs = models.join("blobs");
    std::fs::create_dir_all(&blobs).unwrap();
    let file = blobs.join(format!("sha256-{}-partial", "a".repeat(64)));
    std::fs::write(&file, "x").unwrap();
    let app = router(Config {
        model: "a".into(),
        ollama_url: url,
        data: None,
        uploads: None,
        ollama_models: Some(models.clone()),
        voice_socket: None,
    });
    let _body = started_pull(&app).await;
    let pause = request("POST", "/api/models/pause", json!({ "model": "b" }));
    assert_eq!(run(&app, pause).await.0, StatusCode::NO_CONTENT);
    assert!(file.exists());
    let stop = request("DELETE", "/api/models/pull", json!({ "model": "b" }));
    assert_eq!(removed_of(&run(&app, stop).await.1), true);
    assert!(!file.exists());
    let _ = std::fs::remove_dir_all(models);
}

#[tokio::test]
async fn a_download_goes_on_when_the_page_leaves() {
    let url = endless_pull(vec![format!("sha256:{}", "a".repeat(64))]).await;
    let app = app_with(&url, None);
    let body = started_pull(&app).await;
    // La page part : son flux est fermé.
    drop(body);
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    let (status, answer) = run(&app, request("GET", "/api/models/pulls", Value::Null)).await;
    assert_eq!(status, StatusCode::OK);
    let list: Value = serde_json::from_str(&answer).unwrap();
    assert_eq!(list["pulls"][0]["model"], "b:latest");
    assert_eq!(list["pulls"][0]["paused"], false);
    // La progression se retrouve aussi.
    assert_eq!(list["pulls"][0]["progress"]["status"], "pulling");
    let stop = request("DELETE", "/api/models/pull", json!({ "model": "b" }));
    assert_eq!(run(&app, stop).await.0, StatusCode::OK);
}

/// Le bilan d'un arrêt : sa dernière ligne.
fn removed_of(text: &str) -> Value {
    let last = text.lines().last().unwrap_or_default();
    serde_json::from_str::<Value>(last).unwrap()["removed"].clone()
}

#[tokio::test]
async fn the_instance_identifier_belongs_to_the_data() {
    let first = temporary_data("instance-a");
    let second = temporary_data("instance-b");
    let id = |data: &std::path::PathBuf| {
        let app = app_with(NOWHERE, Some(data.clone()));
        async move {
            let (_, answer) = run(&app, request("GET", "/api/instance", Value::Null)).await;
            serde_json::from_str::<Value>(&answer).unwrap()["id"].clone()
        }
    };
    let kept = id(&first).await;
    assert!(kept.as_str().is_some_and(|id| id.len() == 32), "{kept}");
    assert_eq!(id(&first).await, kept);
    assert_ne!(id(&second).await, kept);
    let none = app_with(NOWHERE, None);
    let (_, answer) = run(&none, request("GET", "/api/instance", Value::Null)).await;
    assert_eq!(answer, r#"{"id":null}"#);
    let _ = std::fs::remove_dir_all(first);
    let _ = std::fs::remove_dir_all(second);
}

#[tokio::test]
async fn removing_a_model_also_removes_its_stale_partials() {
    let url = fake_ollama().await;
    let models = temporary_data("sweep");
    let blobs = models.join("blobs");
    std::fs::create_dir_all(&blobs).unwrap();
    let stale = format!("sha256-{}", "a".repeat(64));
    let shared = format!("sha256-{}", "b".repeat(64));
    let manifest = models.join("manifests/registry.ollama.ai/library/autre");
    std::fs::create_dir_all(&manifest).unwrap();
    let kept_by_manifest = format!("sha256:{}", "b".repeat(64));
    std::fs::write(
        manifest.join("1b"),
        json!({ "layers": [{ "digest": kept_by_manifest }] }).to_string(),
    )
    .unwrap();
    let old = std::time::SystemTime::now() - std::time::Duration::from_secs(3600);
    let mut paths = Vec::new();
    for name in [format!("{stale}-partial-0"), format!("{shared}-partial")] {
        let path = blobs.join(name);
        std::fs::write(&path, "x").unwrap();
        std::fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(old)
            .unwrap();
        paths.push(path);
    }
    let app = router(Config {
        model: "a".into(),
        ollama_url: url,
        data: None,
        uploads: None,
        ollama_models: Some(models.clone()),
        voice_socket: None,
    });
    let delete = request("DELETE", "/api/models", json!({ "model": "a:1b" }));
    assert_eq!(run(&app, delete).await.0, StatusCode::NO_CONTENT);
    assert!(!paths[0].exists(), "partiel non utilisé retiré");
    assert!(paths[1].exists(), "partiel d'un modèle installé gardé");
    let _ = std::fs::remove_dir_all(models);
}

/// Faux Ollama qui reprend comme le vrai : il numérote de 0 à n-1 les morceaux de
/// `blob` qu'il trouve, et échoue s'il lui en manque un à effacer. Compte les demandes.
async fn resuming_ollama(models: std::path::PathBuf, blob: String) -> (String, Arc<Mutex<u32>>) {
    let calls = Arc::new(Mutex::new(0));
    let seen = calls.clone();
    let app = Router::new().route(
        "/api/pull",
        post(move || {
            let (models, blob, seen) = (models.clone(), blob.clone(), seen.clone());
            async move {
                *seen.lock().unwrap() += 1;
                let directory = models.join("blobs");
                let prefix = format!("{blob}-partial-");
                let found = std::fs::read_dir(&directory)
                    .unwrap()
                    .filter(|entry| {
                        let name = entry.as_ref().unwrap().file_name();
                        name.to_string_lossy().starts_with(&prefix)
                    })
                    .count();
                let missing = (0..found).find(|n| !directory.join(format!("{prefix}{n}")).exists());
                let last = match missing {
                    Some(n) => json!({ "error": format!(
                        "remove /root/.ollama/models/blobs/{prefix}{n}: no such file or directory"
                    ) }),
                    None => json!({ "status": "success" }),
                };
                let first = json!({ "status": "pulling", "digest": blob.replacen('-', ":", 1) });
                format!("{first}\n{last}\n")
            }
        }),
    );
    (serve(app).await, calls)
}

/// LUCAS qui voit le dossier des modèles.
fn app_with_models(ollama_url: &str, models: &std::path::Path) -> Router {
    router(Config {
        model: "a".into(),
        ollama_url: ollama_url.into(),
        data: None,
        uploads: None,
        ollama_models: Some(models.to_path_buf()),
        voice_socket: None,
    })
}

/// Crée ces fichiers dans `blobs` et renvoie leurs chemins.
fn blob_files(models: &std::path::Path, names: &[String]) -> Vec<std::path::PathBuf> {
    let blobs = models.join("blobs");
    std::fs::create_dir_all(&blobs).unwrap();
    names
        .iter()
        .map(|name| {
            let path = blobs.join(name);
            std::fs::write(&path, "x").unwrap();
            path
        })
        .collect()
}

fn age(path: &std::path::Path, seconds: u64) {
    let then = std::time::SystemTime::now() - std::time::Duration::from_secs(seconds);
    std::fs::File::options()
        .write(true)
        .open(path)
        .unwrap()
        .set_modified(then)
        .unwrap();
}

#[tokio::test]
async fn a_download_with_missing_parts_is_cleared_and_retried() {
    let blob = format!("sha256-{}", "a".repeat(64));
    let other = format!("sha256-{}", "b".repeat(64));
    let models = temporary_data("repair");
    // L'état relevé après un arrêt : seuls des morceaux épars ont survécu.
    let broken = blob_files(
        &models,
        &["-partial", "-partial-4", "-partial-5", "-partial-11"].map(|s| format!("{blob}{s}")),
    );
    let untouched = blob_files(&models, &[format!("{other}-partial-3")]);
    let (url, calls) = resuming_ollama(models.clone(), blob).await;
    let pull = request("POST", "/api/models/pull", json!({ "model": "b" }));
    let (status, answer) = run(&app_with_models(&url, &models), pull).await;
    assert_eq!(status, StatusCode::OK);
    // La page voit la réussite, jamais l'erreur.
    assert!(answer.contains(r#""status":"success""#), "{answer}");
    assert!(!answer.contains("error"), "{answer}");
    assert_eq!(*calls.lock().unwrap(), 2);
    for path in &broken {
        assert!(!path.exists(), "{path:?}");
    }
    assert!(untouched[0].exists(), "un autre fichier a été touché");
    let _ = std::fs::remove_dir_all(models);
}

#[tokio::test]
async fn a_download_that_still_fails_is_retried_only_once() {
    let blob = format!("sha256-{}", "a".repeat(64));
    let models = temporary_data("stubborn");
    // Un jeu intact : il n'y a rien à réparer, il doit rester.
    let healthy = blob_files(
        &models,
        &["-partial", "-partial-0", "-partial-1"].map(|s| format!("{blob}{s}")),
    );
    let calls = Arc::new(Mutex::new(0));
    let seen = calls.clone();
    let error = format!("remove /m/blobs/{blob}-partial-0: no such file or directory");
    let url = serve(Router::new().route(
        "/api/pull",
        post(move || {
            *seen.lock().unwrap() += 1;
            let line = format!("{}\n", json!({ "error": error }));
            async move { line }
        }),
    ))
    .await;
    let pull = request("POST", "/api/models/pull", json!({ "model": "b" }));
    let (status, answer) = run(&app_with_models(&url, &models), pull).await;
    assert_eq!(status, StatusCode::OK);
    assert!(answer.contains("no such file or directory"), "{answer}");
    assert_eq!(*calls.lock().unwrap(), 2);
    for path in &healthy {
        assert!(path.exists(), "{path:?}");
    }
    let _ = std::fs::remove_dir_all(models);
}

#[tokio::test]
async fn a_partial_set_with_one_recent_file_is_kept_whole() {
    let url = fake_ollama().await;
    let models = temporary_data("whole");
    let blob = format!("sha256-{}", "a".repeat(64));
    let files = blob_files(
        &models,
        &["-partial", "-partial-0", "-partial-1"].map(|s| format!("{blob}{s}")),
    );
    age(&files[0], 3600);
    age(&files[1], 3600);
    let delete = request("DELETE", "/api/models", json!({ "model": "a:1b" }));
    let app = app_with_models(&url, &models);
    assert_eq!(run(&app, delete).await.0, StatusCode::NO_CONTENT);
    for path in &files {
        assert!(path.exists(), "jeu entamé : {path:?}");
    }
    let _ = std::fs::remove_dir_all(models);
}

#[cfg(unix)]
#[tokio::test]
async fn files_of_a_linked_manifest_survive_a_stop() {
    let hex = |c: &str| c.repeat(64);
    let digest = |c: &str| format!("sha256:{}", hex(c));
    let url = endless_pull(vec![digest("c"), digest("d"), digest("e")]).await;
    let models = temporary_data("linked");
    let files = blob_files(
        &models,
        &["c", "d", "e"].map(|c| format!("sha256-{}", hex(c))),
    );
    // `c` est le manifeste lui-même, atteint par un lien ; il cite `d`.
    std::fs::write(
        &files[0],
        json!({ "layers": [{ "digest": digest("d") }] }).to_string(),
    )
    .unwrap();
    let folder = models.join("manifests-v2/ollama.com/library/autre");
    std::fs::create_dir_all(&folder).unwrap();
    std::os::unix::fs::symlink(
        format!("../../../../blobs/sha256-{}", hex("c")),
        folder.join("1b"),
    )
    .unwrap();
    let app = app_with_models(&url, &models);
    let _body = started_pull(&app).await;
    let stop = request("DELETE", "/api/models/pull", json!({ "model": "b" }));
    let (_, answer) = run(&app, stop).await;
    assert_eq!(removed_of(&answer), true);
    assert!(files[0].exists(), "manifeste lié effacé");
    assert!(files[1].exists(), "fichier d'un modèle installé effacé");
    assert!(!files[2].exists(), "fichier du téléchargement arrêté gardé");
    let _ = std::fs::remove_dir_all(models);
}

/// Faux Ollama dont chaque demande de téléchargement reçoit la réponse suivante.
async fn scripted_pull(answers: Vec<(u16, Value)>) -> String {
    let answers = Arc::new(Mutex::new(std::collections::VecDeque::from(answers)));
    serve(Router::new().route(
        "/api/pull",
        post(move || {
            let (status, line) = answers
                .lock()
                .unwrap()
                .pop_front()
                .expect("demande en trop");
            async move { (StatusCode::from_u16(status).unwrap(), format!("{line}\n")) }
        }),
    ))
    .await
}

fn missing_part(c: &str) -> Value {
    let name = format!("sha256-{}", c.repeat(64));
    json!({ "error": format!("remove /m/blobs/{name}-partial-0: no such file or directory") })
}

async fn pulled(url: &str, models: &std::path::Path) -> (StatusCode, String) {
    let pull = request("POST", "/api/models/pull", json!({ "model": "b" }));
    run(&app_with_models(url, models), pull).await
}

#[tokio::test]
async fn each_broken_file_gets_its_own_retry() {
    let models = temporary_data("several");
    let success = json!({ "status": "success" });
    let url = scripted_pull(vec![
        (200, missing_part("a")),
        (200, missing_part("b")),
        (200, success),
    ])
    .await;
    let (_, answer) = pulled(&url, &models).await;
    assert!(
        answer.contains("success") && !answer.contains("error"),
        "{answer}"
    );
    let _ = std::fs::remove_dir_all(models);
}

#[tokio::test]
async fn a_refused_download_says_why() {
    let models = temporary_data("refused");
    let refusal = json!({ "error": "refus" });
    let url = scripted_pull(vec![(500, refusal.clone())]).await;
    let (status, answer) = pulled(&url, &models).await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
    assert!(answer.contains("refus"), "{answer}");
    // Refus du nouvel essai : la page lit déjà, il arrive dans son flux.
    let url = scripted_pull(vec![(200, missing_part("a")), (500, refusal)]).await;
    let (status, answer) = pulled(&url, &models).await;
    assert_eq!(status, StatusCode::OK);
    assert!(answer.contains(r#""error":"refus""#), "{answer}");
    let _ = std::fs::remove_dir_all(models);
}

#[tokio::test]
async fn a_file_shared_by_two_downloads_waits_for_the_last_stop() {
    let url = endless_pull(vec![format!("sha256:{}", "a".repeat(64))]).await;
    let models = temporary_data("twice");
    let files = blob_files(&models, &[format!("sha256-{}-partial", "a".repeat(64))]);
    let app = app_with_models(&url, &models);
    let _first = started_pull(&app).await;
    let second = request("POST", "/api/models/pull", json!({ "model": "c" }));
    let mut body = app
        .clone()
        .oneshot(second)
        .await
        .unwrap()
        .into_body()
        .into_data_stream();
    body.next().await.unwrap().unwrap();
    let stop = |model: &str| request("DELETE", "/api/models/pull", json!({ "model": model }));
    run(&app, stop("b")).await;
    assert!(files[0].exists(), "fichier encore utilisé");
    run(&app, stop("c")).await;
    assert!(!files[0].exists());
    let _ = std::fs::remove_dir_all(models);
}

#[tokio::test]
async fn removing_a_model_spares_a_paused_download() {
    let digest = format!("sha256:{}", "a".repeat(64));
    let line = format!("{}\n", json!({ "status": "pulling", "digest": digest }));
    let url = serve(
        Router::new()
            .route(
                "/api/pull",
                post(move || async move {
                    let first = futures_util::stream::iter([Ok::<_, std::io::Error>(line)]);
                    Body::from_stream(first.chain(futures_util::stream::pending()))
                }),
            )
            .route("/api/delete", delete(|| async { StatusCode::OK })),
    )
    .await;
    let models = temporary_data("paused");
    let files = blob_files(&models, &[format!("sha256-{}-partial", "a".repeat(64))]);
    age(&files[0], 3600);
    let app = app_with_models(&url, &models);
    let _body = started_pull(&app).await;
    let pause = request("POST", "/api/models/pause", json!({ "model": "b" }));
    assert_eq!(run(&app, pause).await.0, StatusCode::NO_CONTENT);
    let removal = request("DELETE", "/api/models", json!({ "model": "autre" }));
    assert_eq!(run(&app, removal).await.0, StatusCode::NO_CONTENT);
    assert!(files[0].exists(), "la reprise a perdu son fichier");
    let _ = std::fs::remove_dir_all(models);
}

#[tokio::test]
async fn a_stop_that_cannot_erase_says_so() {
    let hex = "a".repeat(64);
    for unreadable_manifest in [true, false] {
        let url = endless_pull(vec![format!("sha256:{hex}")]).await;
        let models = temporary_data(&format!("stuck-{unreadable_manifest}"));
        let partial = models.join(format!("blobs/sha256-{hex}-partial"));
        if unreadable_manifest {
            blob_files(&models, &[format!("sha256-{hex}-partial")]);
            std::fs::create_dir_all(models.join("manifests")).unwrap();
            std::fs::write(models.join("manifests/1b"), [0xff, 0xfe]).unwrap();
        } else {
            // Un dossier à la place du fichier : l'effacer échoue.
            std::fs::create_dir_all(&partial).unwrap();
        }
        let app = app_with_models(&url, &models);
        let _body = started_pull(&app).await;
        let stop = request("DELETE", "/api/models/pull", json!({ "model": "b" }));
        let (_, answer) = run(&app, stop).await;
        assert_eq!(removed_of(&answer), false, "{answer}");
        assert!(partial.exists());
        let _ = std::fs::remove_dir_all(models);
    }
}

#[tokio::test]
async fn a_download_that_cannot_be_repaired_shows_the_error() {
    let blob = format!("sha256-{}", "a".repeat(64));
    let models = temporary_data("unrepairable");
    std::fs::create_dir_all(models.join(format!("blobs/{blob}-partial-4"))).unwrap();
    let (url, calls) = resuming_ollama(models.clone(), blob).await;
    let (status, answer) = pulled(&url, &models).await;
    assert_eq!(status, StatusCode::OK);
    assert!(answer.contains("no such file or directory"), "{answer}");
    // Rien de réparé : pas de nouvel essai.
    assert_eq!(*calls.lock().unwrap(), 1);
    let _ = std::fs::remove_dir_all(models);
}

/// Demande avec cette session ; renvoie le statut et le corps.
async fn with_session(
    app: &Router,
    session: &str,
    method: &str,
    path: &str,
    body: Value,
) -> (StatusCode, Value) {
    let mut asked = request(method, path, body);
    if !session.is_empty() {
        asked
            .headers_mut()
            .insert("x-lucas-session", session.parse().unwrap());
    }
    let response = app.clone().oneshot(asked).await.unwrap();
    let status = response.status();
    let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
        .await
        .unwrap();
    (status, serde_json::from_slice(&bytes).unwrap_or_default())
}

fn on_disk(data: &std::path::Path, name: &str) -> String {
    String::from_utf8_lossy(&std::fs::read(data.join(name)).unwrap()).into_owned()
}

#[tokio::test]
async fn a_password_encrypts_the_data_and_closes_the_api() {
    let data = temporary_data("vault");
    let app = app_with(NOWHERE, Some(data.clone()));
    let settings = json!({ "system_prompt": "consigne privée", "providers": [
        { "name": "x", "url": "https://exemple.test/v1", "key": "sk-tres-secret" } ] });
    let (status, _) = with_session(&app, "", "PUT", "/api/settings", settings).await;
    assert_eq!(status, StatusCode::OK);
    assert!(on_disk(&data, "settings.json").contains("sk-tres-secret"));

    let weak = json!({ "password": "court" });
    let (status, _) = with_session(&app, "", "POST", "/api/vault/enable", weak).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let password = json!({ "password": "un mot de passe" });
    let (status, enabled) =
        with_session(&app, "", "POST", "/api/vault/enable", password.clone()).await;
    assert_eq!(status, StatusCode::OK);
    let session = enabled["session"].as_str().unwrap().to_string();
    assert_eq!(session.len(), 64);
    let key = enabled["key"].as_str().unwrap().to_string();
    let written = on_disk(&data, "settings.json");
    assert!(!written.contains("sk-tres-secret") && !written.contains("consigne"));

    // Sans la session, l'API est fermée ; la page et son état restent accessibles.
    for (method, path) in [
        ("GET", "/api/settings"),
        ("PUT", "/api/settings"),
        ("GET", "/api/models"),
        ("POST", "/api/chat"),
        ("GET", "/api/chat/a"),
        ("POST", "/api/models/pull"),
        ("POST", "/api/files?name=a"),
        ("POST", "/api/models/import?name=a"),
        ("GET", "/api/voice"),
        ("POST", "/api/voice/transcribe"),
        ("POST", "/api/voice/speak"),
        ("POST", "/api/vault/enable"),
        ("POST", "/api/vault/disable"),
    ] {
        for wrong in ["", "devine"] {
            let body = password.clone();
            let (status, _) = with_session(&app, wrong, method, path, body).await;
            assert_eq!(status, StatusCode::LOCKED, "{method} {path} {wrong}");
        }
    }
    for path in ["/api/health", "/api/instance", "/api/vault"] {
        let (status, _) = with_session(&app, "", "GET", path, Value::Null).await;
        assert_eq!(status, StatusCode::OK, "{path}");
    }
    let (_, state) = with_session(&app, "", "GET", "/api/vault", Value::Null).await;
    assert_eq!(state["enabled"], true);
    assert_eq!(state["open"], false);
    assert_eq!(state["key"], Value::Null);
    let (status, read) = with_session(&app, &session, "GET", "/api/settings", Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(read["system_prompt"], "consigne privée");
    assert_eq!(read["providers"][0]["has_key"], true);

    // Redémarrage : l'ancienne session ne vaut plus rien.
    let app = app_with(NOWHERE, Some(data.clone()));
    let (status, _) = with_session(&app, &session, "GET", "/api/settings", Value::Null).await;
    assert_eq!(status, StatusCode::LOCKED);
    let bad = json!({ "password": "pas le bon mot" });
    let (status, refused) = with_session(&app, "", "POST", "/api/vault/unlock", bad).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(refused["session"], Value::Null);
    let (status, unlocked) =
        with_session(&app, "", "POST", "/api/vault/unlock", password.clone()).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(unlocked["key"], key.as_str());
    let session = unlocked["session"].as_str().unwrap().to_string();
    let (_, read) = with_session(&app, &session, "GET", "/api/settings", Value::Null).await;
    assert_eq!(read["system_prompt"], "consigne privée");

    let (status, disabled) =
        with_session(&app, &session, "POST", "/api/vault/disable", password).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(disabled["key"], key.as_str());
    assert!(on_disk(&data, "settings.json").contains("sk-tres-secret"));
    // Plus de mot de passe : l'API répond, et la clé reste offerte aux navigateurs en retard.
    let (status, _) = with_session(&app, "", "GET", "/api/settings", Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    let (_, state) = with_session(&app, "", "GET", "/api/vault", Value::Null).await;
    assert_eq!(state["enabled"], false);
    assert_eq!(state["key"], key.as_str());
    let _ = std::fs::remove_dir_all(data);
}

#[tokio::test]
async fn without_a_data_folder_there_is_nothing_to_encrypt() {
    let app = app_with(NOWHERE, None);
    let password = json!({ "password": "un mot de passe" });
    let (status, _) = with_session(&app, "", "POST", "/api/vault/enable", password).await;
    assert_eq!(status, StatusCode::CONFLICT);
    let (_, state) = with_session(&app, "", "GET", "/api/vault", Value::Null).await;
    assert_eq!(state["available"], false);
    assert_eq!(state["open"], true);
}

#[tokio::test]
async fn what_is_saved_after_activation_stays_encrypted() {
    let data = temporary_data("vault-writes");
    let url = fake_ollama().await;
    let app = app_with(&url, Some(data.clone()));
    let password = json!({ "password": "éééééééé" });
    let short = json!({ "password": "ééééééé" });
    let (status, _) = with_session(&app, "", "POST", "/api/vault/enable", short).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (_, enabled) = with_session(&app, "", "POST", "/api/vault/enable", password.clone()).await;
    let session = enabled["session"].as_str().unwrap().to_string();

    let settings = json!({ "system_prompt": "consigne ajoutée", "providers": [] });
    let (status, _) = with_session(&app, &session, "PUT", "/api/settings", settings).await;
    assert_eq!(status, StatusCode::OK);
    let rename = json!({ "model": "a:1b", "name": "Surnom privé" });
    let (status, _) = with_session(&app, &session, "POST", "/api/models/rename", rename).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert!(!on_disk(&data, "settings.json").contains("consigne"));
    assert!(!on_disk(&data, "aliases.json").contains("Surnom"));

    // Après un redémarrage, le déverrouillage relit aussi les noms.
    let app = app_with(&url, Some(data.clone()));
    let (_, first) = with_session(&app, "", "POST", "/api/vault/unlock", password.clone()).await;
    let (_, second) = with_session(&app, "", "POST", "/api/vault/unlock", password.clone()).await;
    assert_ne!(first["session"], second["session"]);
    let session = first["session"].as_str().unwrap().to_string();
    let (_, models) = with_session(&app, &session, "GET", "/api/models", Value::Null).await;
    assert!(models.to_string().contains("Surnom privé"), "{models}");

    // Retirer puis remettre : les anciennes sessions ne valent plus rien.
    with_session(
        &app,
        &session,
        "POST",
        "/api/vault/disable",
        password.clone(),
    )
    .await;
    with_session(&app, "", "POST", "/api/vault/enable", password).await;
    let (status, _) = with_session(&app, &session, "GET", "/api/settings", Value::Null).await;
    assert_eq!(status, StatusCode::LOCKED);
    let _ = std::fs::remove_dir_all(data);
}

// ── Voix ────────────────────────────────────────────────────────────────────

/// Demandes reçues par le faux service vocal : chemin, type et corps.
type Heard = Arc<Mutex<Vec<(String, String, Vec<u8>)>>>;

async fn fake_voice() -> (std::path::PathBuf, Heard) {
    let heard = Heard::default();
    let log = heard.clone();
    let app = Router::new()
        .fallback(move |request: Request<Body>| async move {
            let path = request.uri().path_and_query().unwrap().to_string();
            let kind = request.headers()["content-type"]
                .to_str()
                .unwrap()
                .to_string();
            let body = axum::body::to_bytes(request.into_body(), 32 << 20)
                .await
                .unwrap()
                .to_vec();
            log.lock().unwrap().push((path.clone(), kind, body.clone()));
            match (path.as_str(), body.as_slice()) {
                (_, b"refus") => (
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "error": "Enregistrement illisible." })),
                )
                    .into_response(),
                // Un statut du service ne doit pas être pris pour celui de LUCAS.
                (_, b"panne") => {
                    (StatusCode::LOCKED, Json(json!({ "error": "interne" }))).into_response()
                }
                (_, b"bizarre") => "pas du json".into_response(),
                (address, _) if address.starts_with("/transcribe?") => {
                    Json(json!({ "text": "bonjour", "autre": 1 })).into_response()
                }
                _ => ([("content-type", "text/html")], "RIFFson").into_response(),
            }
        })
        .layer(DefaultBodyLimit::disable());
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    let next = NEXT.fetch_add(1, Ordering::Relaxed);
    // Un chemin court : celui d'une prise est limité à une centaine d'octets.
    let socket = std::env::temp_dir().join(format!("lv-{}-{next}", std::process::id()));
    let _ = std::fs::remove_file(&socket);
    let listener = tokio::net::UnixListener::bind(&socket).unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await });
    (socket, heard)
}

/// Prise où rien n'écoute.
fn silence() -> std::path::PathBuf {
    std::env::temp_dir().join("lv-absente")
}

fn app_with_voice(voice_socket: Option<std::path::PathBuf>) -> Router {
    router(Config {
        model: "a".into(),
        ollama_url: NOWHERE.into(),
        data: None,
        uploads: None,
        ollama_models: None,
        voice_socket,
    })
}

fn voice_post(path: &str, body: impl Into<Body>) -> Request<Body> {
    Request::post(path)
        .header("host", "localhost:8080")
        .header("origin", "http://localhost:8080")
        .header("content-type", "application/json")
        .body(body.into())
        .unwrap()
}

const TRANSCRIBE: &str = "/api/voice/transcribe";
const SPEAK: &str = "/api/voice/speak";

#[tokio::test]
async fn relays_the_recording_and_returns_its_text() {
    let (socket, heard) = fake_voice().await;
    let app = app_with_voice(Some(socket));
    // Au-delà de la limite par défaut du serveur (2 Mo).
    let audio = vec![7u8; 3 << 20];
    let (status, body) = run(&app, voice_post(TRANSCRIBE, audio.clone())).await;
    assert_eq!(status, 200);
    let body: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(body, json!({ "text": "bonjour" }));
    let heard = heard.lock().unwrap();
    assert_eq!(heard.len(), 1);
    assert_eq!(heard[0].0, "/transcribe?language=fr");
    assert_eq!(heard[0].1, "application/octet-stream");
    assert!(heard[0].2 == audio);
}

#[tokio::test]
async fn bounds_the_recording_and_the_text() {
    let (socket, heard) = fake_voice().await;
    let app = app_with_voice(Some(socket));
    let limit = 10 << 20;
    let (status, _) = run(&app, voice_post(TRANSCRIBE, vec![0u8; limit + 1])).await;
    assert_eq!(status, 413);
    assert_eq!(run(&app, voice_post(TRANSCRIBE, "")).await.0, 400);
    for text in [" \n ".to_string(), "é".repeat(5001)] {
        let body = json!({ "text": text }).to_string();
        assert_eq!(run(&app, voice_post(SPEAK, body)).await.0, 400);
    }
    assert!(heard.lock().unwrap().is_empty());
    assert_eq!(
        run(&app, voice_post(TRANSCRIBE, vec![0u8; limit])).await.0,
        200
    );
    // Des caractères, pas des octets.
    let body = json!({ "text": "é".repeat(5000) }).to_string();
    assert_eq!(run(&app, voice_post(SPEAK, body)).await.0, 200);
}

#[tokio::test]
async fn speaks_a_text_as_audio() {
    let (socket, heard) = fake_voice().await;
    let app = app_with_voice(Some(socket));
    let body = json!({ "text": "  Salut  " }).to_string();
    let response = app.oneshot(voice_post(SPEAK, body)).await.unwrap();
    assert_eq!(response.status(), 200);
    // Le type est imposé par LUCAS, quoi qu'annonce le service.
    assert_eq!(response.headers()["content-type"], "audio/wav");
    let bytes = axum::body::to_bytes(response.into_body(), 1 << 20)
        .await
        .unwrap();
    assert_eq!(&bytes[..], b"RIFFson");
    let heard = heard.lock().unwrap();
    assert_eq!(heard[0].0, "/speak");
    assert_eq!(heard[0].1, "application/json");
    let sent: Value = serde_json::from_slice(&heard[0].2).unwrap();
    assert_eq!(sent, json!({ "text": "Salut", "voice": "claire" }));
}

#[tokio::test]
async fn explains_voice_failures() {
    let (socket, _) = fake_voice().await;
    let app = app_with_voice(Some(socket));
    for (body, status, message) in [
        ("refus", 400, "Enregistrement illisible."),
        ("panne", 502, "Le service vocal ne répond pas."),
        ("bizarre", 502, "Le service vocal ne répond pas."),
    ] {
        let (got, answer) = run(&app, voice_post(TRANSCRIBE, body)).await;
        let answer: Value = serde_json::from_str(&answer).unwrap();
        assert_eq!(
            (got.as_u16(), answer["error"].as_str().unwrap()),
            (status, message),
            "{body}"
        );
    }
    let stopped = app_with_voice(Some(silence()));
    assert_eq!(run(&stopped, voice_post(TRANSCRIBE, "a")).await.0, 502);
}

#[tokio::test]
async fn says_whether_the_voice_is_installed() {
    for (socket, available) in [(Some(silence()), true), (None, false)] {
        let app = app_with_voice(socket);
        let (status, body) = run(&app, request("GET", "/api/voice", Value::Null)).await;
        assert_eq!(status, 200);
        let body: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(body, json!({ "available": available }));
    }
    let app = app_with_voice(None);
    assert_eq!(run(&app, voice_post(TRANSCRIBE, "a")).await.0, 503);
    let body = json!({ "text": "a" }).to_string();
    assert_eq!(run(&app, voice_post(SPEAK, body)).await.0, 503);
}

#[tokio::test]
async fn passes_the_chosen_language_and_voice_only_if_known() {
    let (socket, heard) = fake_voice().await;
    let app = app_with_voice(Some(socket));
    let english = format!("{TRANSCRIBE}?language=en");
    assert_eq!(run(&app, voice_post(&english, "a")).await.0, 200);
    let body = json!({ "text": "a", "voice": "alba" }).to_string();
    assert_eq!(run(&app, voice_post(SPEAK, body)).await.0, 200);
    {
        let heard = heard.lock().unwrap();
        assert_eq!(heard[0].0, "/transcribe?language=en");
        let sent: Value = serde_json::from_slice(&heard[1].2).unwrap();
        assert_eq!(sent["voice"], "alba");
    }
    for language in ["de", "fr%26x%3D1", ""] {
        let path = format!("{TRANSCRIBE}?language={language}");
        assert_eq!(run(&app, voice_post(&path, "a")).await.0, 400, "{language}");
    }
    for voice in ["../siwis", "upmc", ""] {
        let body = json!({ "text": "a", "voice": voice }).to_string();
        assert_eq!(run(&app, voice_post(SPEAK, body)).await.0, 400, "{voice}");
    }
    assert_eq!(heard.lock().unwrap().len(), 2);
}

#[tokio::test]
async fn tells_the_voice_when_the_call_is_awaited() {
    let (socket, heard) = fake_voice().await;
    let app = app_with_voice(Some(socket));
    let path = format!("{TRANSCRIBE}?language=fr&call=true");
    assert_eq!(run(&app, voice_post(&path, "a")).await.0, 200);
    assert_eq!(heard.lock().unwrap()[0].0, "/transcribe?language=fr&call=1");
}
