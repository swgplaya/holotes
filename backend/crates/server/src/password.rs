// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

use argon2::{
    Algorithm, Argon2, Params, Version,
    password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString},
};
use holotes_application::identity::Error;
use sha2::{Digest, Sha256};
use std::sync::Arc;
use tokio::sync::Semaphore;
use uuid::Uuid;

#[derive(Clone)]
pub struct Passwords(Arc<Semaphore>);

impl Passwords {
    pub fn new(parallelism: usize) -> Self {
        Self(Arc::new(Semaphore::new(parallelism)))
    }

    async fn job<T: Send + 'static>(
        &self,
        work: impl FnOnce() -> T + Send + 'static,
    ) -> Result<T, Error> {
        let permit = self
            .0
            .clone()
            .try_acquire_owned()
            .map_err(|_| Error::Unavailable)?;
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            work()
        })
        .await
        .map_err(|_| Error::Unavailable)
    }

    pub async fn hash(&self, password: String) -> Result<String, Error> {
        self.job(move || {
            let params = Params::new(19_456, 2, 1, None).map_err(|_| Error::Unavailable)?;
            let salt = SaltString::encode_b64(Uuid::new_v4().as_bytes())
                .map_err(|_| Error::Unavailable)?;
            Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
                .hash_password(password.as_bytes(), &salt)
                .map(|hash| hash.to_string())
                .map_err(|_| Error::Unavailable)
        })
        .await?
    }

    pub async fn verify(&self, password: String, hash: String) -> Result<bool, Error> {
        self.job(move || {
            PasswordHash::new(&hash).is_ok_and(|hash| {
                Argon2::default()
                    .verify_password(password.as_bytes(), &hash)
                    .is_ok()
            })
        })
        .await
    }
}

pub fn token() -> String {
    format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple())
}

pub fn digest(value: &str) -> [u8; 32] {
    Sha256::digest(value.as_bytes()).into()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn unique_salts_and_password_verification() {
        let worker = Passwords::new(1);
        let plaintext = "fixture-length-password";
        let start = std::time::Instant::now();
        let first = worker.hash(plaintext.into()).await.unwrap();
        eprintln!(
            "Argon2id m=19456 t=2 p=1: {} ms",
            start.elapsed().as_millis()
        );
        let second = worker.hash(plaintext.into()).await.unwrap();
        assert_ne!(first, second);
        assert!(first.starts_with("$argon2id$v=19$m=19456,t=2,p=1$"));
        assert!(
            worker
                .verify(plaintext.into(), first.clone())
                .await
                .unwrap()
        );
        assert!(
            !worker
                .verify("incorrect-password".into(), first)
                .await
                .unwrap()
        );
        assert_ne!(token(), token());
    }
}
