// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

use fluent_bundle::{FluentBundle, FluentResource};

pub fn text(key: &str) -> String {
    let locale = "ru".parse().expect("valid Russian locale");
    let mut bundle = FluentBundle::new(vec![locale]);
    let resource = FluentResource::try_new(include_str!("../../../../locales/ru/cli.ftl").into())
        .expect("validated CLI Fluent resource");
    bundle.add_resource(resource).expect("unique CLI messages");
    let pattern = bundle
        .get_message(key)
        .and_then(|message| message.value())
        .expect("known CLI message");
    bundle
        .format_pattern(pattern, None, &mut Vec::new())
        .into_owned()
}

#[cfg(test)]
mod tests {
    #[test]
    fn canonical_cli_catalog_is_available() {
        assert!(super::text("cli-password").contains("Пароль"));
    }
}
