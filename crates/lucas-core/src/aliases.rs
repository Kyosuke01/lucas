//! Noms d'affichage des modèles. Le modèle garde son nom dans Ollama : seul
//! LUCAS l'appelle autrement.

use crate::{names::canonical, vault::Vault};
use std::{
    collections::BTreeMap,
    io,
    path::PathBuf,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
};

#[derive(Clone, Default)]
pub struct Aliases {
    file: Option<PathBuf>,
    vault: Vault,
    /// Nom du modèle (forme comparable) vers nom d'affichage.
    names: Arc<Mutex<BTreeMap<String, String>>>,
}

impl Aliases {
    /// Sans fichier, les noms ne sont gardés qu'en mémoire.
    pub fn load(file: Option<PathBuf>, vault: Vault) -> Self {
        let aliases = Self {
            file,
            vault,
            names: Arc::default(),
        };
        aliases.reload();
        aliases
    }

    /// Relit le fichier. Verrouillé, il attend le mot de passe.
    pub fn reload(&self) {
        let Some(file) = self.file.as_deref().filter(|_| !self.vault.is_locked()) else {
            return;
        };
        let names = self
            .vault
            .read(file)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        *self.lock() = names;
    }

    pub fn get(&self, model: &str) -> Option<String> {
        self.lock().get(&canonical(model)).cloned()
    }

    /// `None` rend au modèle son propre nom.
    pub fn set(&self, model: &str, alias: Option<&str>) -> io::Result<()> {
        let mut names = self.lock();
        let mut updated = names.clone();
        match alias {
            Some(alias) => updated.insert(canonical(model), alias.to_string()),
            None => updated.remove(&canonical(model)),
        };
        if updated != *names {
            if let Some(path) = &self.file {
                self.vault.write(path, &serde_json::to_vec(&updated)?)?;
            }
            *names = updated;
        }
        Ok(())
    }

    fn lock(&self) -> MutexGuard<'_, BTreeMap<String, String>> {
        self.names.lock().unwrap_or_else(PoisonError::into_inner)
    }
}
