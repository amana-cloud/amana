//! Where a client keeps its secrets: the system's own store, as each client reaches it (the
//! desktop's Keychain, Credential Manager or Secret Service; the phone's keychain or keystore).

/// Secrets kept by key.
pub trait Secrets: Send + Sync {
    fn get(&self, key: &str) -> Option<String>;
    fn set(&self, key: &str, secret: &str);
    fn forget(&self, key: &str);
    /// What is kept under `key`, none when nothing is, or why the store could not be read: what
    /// would be lost for nothing kept is not given up for a store that is locked.
    fn read(&self, key: &str) -> Result<Option<String>, String> {
        Ok(self.get(key))
    }
    /// Keeps `value` under `key`, or says why it could not.
    fn write(&self, key: &str, value: &str) -> Result<(), String> {
        self.set(key, value);
        Ok(())
    }
}

/// Secrets kept in memory, shared with whoever made them: for tests.
#[derive(Clone, Default)]
pub struct Memory(pub std::sync::Arc<std::sync::Mutex<std::collections::HashMap<String, String>>>);

impl Secrets for Memory {
    fn get(&self, key: &str) -> Option<String> {
        self.0.lock().unwrap().get(key).cloned()
    }
    fn set(&self, key: &str, secret: &str) {
        self.0.lock().unwrap().insert(key.into(), secret.into());
    }
    fn forget(&self, key: &str) {
        self.0.lock().unwrap().remove(key);
    }
}
