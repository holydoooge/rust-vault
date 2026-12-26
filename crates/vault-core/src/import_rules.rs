//! One set of per-vault rules for native imports and LAN uploads.
//! Only the desktop edits the rules. Skip reports contain source-relative names,
//! never a full disk path or the user's custom pattern list.
use crate::error::{VaultError, VaultResult};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct ImportSettings {
    pub skip_system_files: bool,
    pub skip_macos_metadata: bool,
    pub skip_dot_names: bool,
    pub patterns: Vec<String>,
    pub show_skipped: bool,
}

impl Default for ImportSettings {
    fn default() -> Self {
        Self {
            skip_system_files: true,
            skip_macos_metadata: false,
            skip_dot_names: false,
            patterns: Vec::new(),
            show_skipped: true,
        }
    }
}

impl ImportSettings {
    pub(crate) fn normalized(mut self) -> VaultResult<Self> {
        let mut seen = std::collections::HashSet::new();
        let mut patterns = Vec::new();
        for raw in self.patterns {
            let pattern = raw.trim();
            if pattern.is_empty() {
                continue;
            }
            if pattern.chars().count() > 128
                || pattern.contains(['/', '\\'])
                || pattern.chars().any(char::is_control)
                || matches!(pattern, "." | "..")
            {
                return Err(VaultError::InvalidInput(
                    "忽略规则须为不含路径分隔符的名称，每条最多 128 个字符".into(),
                ));
            }
            if seen.insert(pattern.to_lowercase()) {
                patterns.push(pattern.to_string());
            }
        }
        if patterns.len() > 64 {
            return Err(VaultError::InvalidInput("最多可设置 64 条忽略规则".into()));
        }
        self.patterns = patterns;
        Ok(self)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SkipReason {
    SystemFile,
    MacosMetadata,
    DotName,
    CustomPattern,
    Link,
    Unreadable,
    IncompleteFolder,
    Unsupported,
    InvalidName,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ImportSkip {
    pub path: String,
    pub is_folder: bool,
    pub reason: SkipReason,
}

pub(crate) struct ImportFilter {
    pub settings: ImportSettings,
    patterns: Vec<Vec<char>>,
}

impl ImportFilter {
    pub fn new(settings: ImportSettings) -> Self {
        let patterns = settings
            .patterns
            .iter()
            .map(|p| p.to_lowercase().chars().collect())
            .collect();
        Self { settings, patterns }
    }

    pub fn reason(&self, name: &str, is_folder: bool) -> Option<SkipReason> {
        let raw = name;
        let name = name.trim().to_lowercase();
        if self.settings.skip_system_files
            && !is_folder
            && matches!(
                name.as_str(),
                "thumbs.db" | "desktop.ini" | ".ds_store" | "ehthumbs.db" | "ehthumbs_vista.db"
            )
        {
            return Some(SkipReason::SystemFile);
        }
        if self.settings.skip_macos_metadata
            && ((!is_folder && name.starts_with("._"))
                || (is_folder
                    && matches!(
                        name.as_str(),
                        "__macosx" | ".spotlight-v100" | ".trashes" | ".fseventsd"
                    )))
        {
            return Some(SkipReason::MacosMetadata);
        }
        if self.settings.skip_dot_names && name.starts_with('.') {
            return Some(SkipReason::DotName);
        }
        if !self.patterns.is_empty() {
            let letters: Vec<_> = name.chars().collect();
            if self
                .patterns
                .iter()
                .any(|pattern| matches_pattern(pattern, &letters))
            {
                return Some(SkipReason::CustomPattern);
            }
        }
        if crate::names::sanitize_name(raw).is_err() {
            return Some(SkipReason::InvalidName);
        }
        None
    }

    /// Stop at the first excluded directory, as the native directory walk does.
    #[cfg(feature = "http-server")]
    pub fn skipped_path(&self, parts: &[String], directory: bool) -> Option<ImportSkip> {
        for (i, name) in parts.iter().enumerate() {
            let is_folder = directory || i + 1 < parts.len();
            if let Some(reason) = self.reason(name, is_folder) {
                return Some(ImportSkip {
                    path: parts[..=i].join("/"),
                    is_folder,
                    reason,
                });
            }
        }
        None
    }
}

// Match one whole name, with '*' and '?' only. Retry at the last star without
// recursing or compiling user input into a regular expression.
fn matches_pattern(pattern: &[char], name: &[char]) -> bool {
    let (mut p, mut i) = (0, 0);
    let mut star = None;
    while i < name.len() {
        match pattern.get(p) {
            Some('*') => {
                p += 1;
                star = Some((p, i));
            }
            Some(c) if *c == '?' || *c == name[i] => {
                i += 1;
                p += 1;
            }
            _ => match star {
                None => return false,
                Some((retry, start)) => {
                    i = start + 1;
                    p = retry;
                    star = Some((retry, i));
                }
            },
        }
    }
    pattern[p..].iter().all(|c| *c == '*')
}
