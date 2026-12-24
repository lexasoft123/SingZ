#[derive(Clone, Debug, PartialEq, Eq)]
#[cfg_attr(feature = "ui-tests", derive(serde::Serialize), serde(untagged))]
pub(super) enum Notice {
    Error(String),
    Information(String),
}

impl Notice {
    pub fn error(text: impl Into<String>) -> Self {
        Self::Error(text.into())
    }

    pub fn information(text: impl Into<String>) -> Self {
        Self::Information(text.into())
    }

    pub fn is_error(&self) -> bool {
        matches!(self, Self::Error(_))
    }

    #[cfg(feature = "ui-tests")]
    pub fn as_str(&self) -> &str {
        self
    }

    pub fn append_line(&mut self, line: &str) {
        let text = match self {
            Self::Error(text) | Self::Information(text) => text,
        };
        text.push('\n');
        text.push_str(line);
    }
}

impl std::ops::Deref for Notice {
    type Target = str;

    fn deref(&self) -> &str {
        match self {
            Self::Error(text) | Self::Information(text) => text,
        }
    }
}

impl std::fmt::Display for Notice {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self)
    }
}
