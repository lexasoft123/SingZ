//! Candidate order matches the shared Electron generator before seeded shuffling.
use super::{Config, DEFAULT_MELODY_LENGTH, MelodyLevel, Prompt, Target};
use crate::training_music;
use std::collections::HashSet;

#[derive(Clone, Debug, PartialEq)]
pub struct MelodyGrid {
    pub rows: Vec<MelodyRow>,
    pub notes: Vec<MelodyDot>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct MelodyRow {
    pub midi: i32,
    pub y: f64,
    pub label: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct MelodyDot {
    pub x: f64,
    pub y: f64,
    pub interval: Option<i16>,
}

pub(super) fn grid(prompt: &Prompt, config: &Config) -> Option<MelodyGrid> {
    let low = i32::from(prompt.targets.iter().map(|note| note.midi).min()?) - 1;
    let high = i32::from(prompt.targets.iter().map(|note| note.midi).max()?) + 1;
    let scale = config.steps(false);
    let y = |midi: i32| f64::from(high - midi) / f64::from(high - low);
    let rows = (low..=high)
        .rev()
        .map(|midi| {
            let label = prompt
                .targets
                .iter()
                .rev()
                .find(|note| i32::from(note.midi) == midi)
                .map(|note| note.note_name.clone())
                .or_else(|| {
                    scale
                        .contains(&(midi - i32::from(config.tonic)).rem_euclid(12))
                        .then(|| training_music::note_name(midi, config.tonic.into(), config.minor))
                });
            MelodyRow {
                midi,
                y: y(midi),
                label,
            }
        })
        .collect();
    let notes = prompt
        .targets
        .iter()
        .enumerate()
        .map(|(index, note)| MelodyDot {
            x: (index as f64 + 0.5) / prompt.targets.len() as f64,
            y: y(note.midi.into()),
            interval: index
                .checked_sub(1)
                .map(|previous| i16::from(note.midi) - i16::from(prompt.targets[previous].midi)),
        })
        .collect();
    Some(MelodyGrid { rows, notes })
}

pub(super) fn candidates(config: &Config) -> Vec<Vec<Target>> {
    let level = config.melody_level.unwrap_or_default();
    let length = usize::from(config.melody_length.unwrap_or(DEFAULT_MELODY_LENGTH));
    let steps = config.steps(config.harmonic_scale);
    let wide = matches!(level, MelodyLevel::Wide | MelodyLevel::Chromatic);
    let (top, leap) = match level {
        MelodyLevel::FirstPhrases => (2, 4),
        MelodyLevel::Wide | MelodyLevel::Chromatic => (7, 7),
        _ => (4, 4),
    };
    let mut results = Vec::new();
    let mut seen = HashSet::new();
    for tonic in (config.low..=config.high).filter(|midi| midi % 12 == config.tonic) {
        let notes: Vec<_> = (0..=top)
            .map(|index| {
                let midi = i32::from(tonic) + steps[index % 7] + (index / 7) as i32 * 12;
                config.target(midi, (index % 7 + 1) as u8, config.harmonic_scale)
            })
            .collect();
        let vocabulary = Vocabulary {
            config,
            notes: &notes,
            leap,
            span: notes[top].midi - tonic,
        };
        let mut add = |phrase: &[Target]| {
            if phrase.len() == length
                && vocabulary.valid(phrase)
                && seen.insert(phrase.iter().map(|note| note.midi).collect::<Vec<_>>())
            {
                results.push(phrase.to_vec());
            }
        };
        match level {
            MelodyLevel::Motifs if length != 3 => {
                for a in [0, 2, 4] {
                    for b in 0..=top {
                        if length == 5 {
                            add(&[a, b, a, b, 0].map(|i| notes[i].clone()));
                        } else {
                            for c in 0..=top as i32 {
                                for d in [c, c - 1, c + 1] {
                                    if (0..=top as i32).contains(&d) {
                                        add(&[a, b, c as usize, a, b, d as usize, 0]
                                            .map(|i| notes[i].clone()));
                                    }
                                }
                            }
                        }
                    }
                }
            }
            MelodyLevel::Chromatic => vocabulary.chromatic(length, &mut add),
            _ => {
                let starts: &[_] = if level == MelodyLevel::FirstPhrases {
                    &[0, 2]
                } else {
                    &[0, 2, 4]
                };
                for phrase in vocabulary.walks(length, starts, 32) {
                    add(&phrase);
                }
                if wide && length >= 5 {
                    let ascent: &[_] = if length == 5 {
                        &[0, 2, 4, 5, 7]
                    } else {
                        &[0, 1, 2, 3, 4, 5, 7]
                    };
                    let mut phrase: Vec<_> = ascent.iter().map(|&i| notes[i].clone()).collect();
                    add(&phrase);
                    phrase.reverse();
                    add(&phrase);
                }
            }
        }
    }
    results
}

struct Vocabulary<'a> {
    config: &'a Config,
    notes: &'a [Target],
    leap: i16,
    span: u8,
}

impl Vocabulary<'_> {
    fn valid(&self, phrase: &[Target]) -> bool {
        let mut low = u8::MAX;
        let mut high = 0;
        for note in phrase {
            if !(self.config.low..=self.config.high).contains(&note.midi) {
                return false;
            }
            low = low.min(note.midi);
            high = high.max(note.midi);
        }
        let mut previous_step: i16 = 0;
        for pair in phrase.windows(2) {
            let step = i16::from(pair[1].midi) - i16::from(pair[0].midi);
            if step == 0
                || step.abs() == 6
                || step.abs() > self.leap
                || (pair[0].midi % 12 == (self.config.tonic + 11) % 12 && step != 1)
                || (previous_step.abs() >= 5 && (step.abs() > 2 || step * previous_step >= 0))
            {
                return false;
            }
            previous_step = step;
        }
        high - low <= self.span
    }

    fn walks(&self, count: usize, starts: &[usize], limit: usize) -> Vec<Vec<Target>> {
        let mut paths = Vec::new();
        for &start in starts {
            let mut phrase = vec![self.notes[start].clone()];
            if self.valid(&phrase) {
                let end = paths.len() + limit;
                self.visit(count, start, &mut phrase, &mut paths, end);
            }
        }
        paths
    }

    fn visit(
        &self,
        count: usize,
        current: usize,
        phrase: &mut Vec<Target>,
        paths: &mut Vec<Vec<Target>>,
        end: usize,
    ) {
        if paths.len() == end {
            return;
        }
        if phrase.len() == count {
            if current % 7 == 0 {
                paths.push(phrase.clone());
            }
            return;
        }
        for delta in [1, -1, 2, -2, 3, -3, 4, -4] {
            let Some(next) = current.checked_add_signed(delta) else {
                continue;
            };
            if let Some(note) = self.notes.get(next) {
                phrase.push(note.clone());
                if self.valid(phrase) {
                    self.visit(count, next, phrase, paths, end);
                }
                phrase.pop();
            }
        }
    }

    fn chromatic(&self, length: usize, add: &mut impl FnMut(&[Target])) {
        let neighbor_bases = if length == 3 {
            vec![vec![self.notes[0].clone()]]
        } else {
            self.walks(length - 2, &[0, 2, 4], 12)
        };
        for base in neighbor_bases {
            for (index, note) in base.iter().enumerate() {
                for step in [-1, 1] {
                    if let Some(altered) = self.altered(note, step) {
                        let mut phrase = base.clone();
                        phrase.splice(index + 1..index + 1, [altered, note.clone()]);
                        add(&phrase);
                    }
                }
            }
        }
        for base in self.walks(length - 1, &[0, 1, 2, 4, 6], 12) {
            for (index, pair) in base.windows(2).enumerate() {
                let step = i16::from(pair[1].midi) - i16::from(pair[0].midi);
                if step.abs() == 2 {
                    if let Some(altered) = self.altered(&pair[0], step.signum() as i8) {
                        let mut phrase = base.clone();
                        phrase.insert(index + 1, altered);
                        add(&phrase);
                    }
                }
            }
        }
    }

    fn altered(&self, base: &Target, alteration: i8) -> Option<Target> {
        let midi = base.midi.checked_add_signed(alteration)?;
        if self.notes.iter().any(|note| note.midi % 12 == midi % 12) {
            return None;
        }
        let spelling = base
            .note_name
            .trim_end_matches(|c: char| c.is_ascii_digit() || c == '-');
        let accidental = spelling
            .chars()
            .skip(1)
            .fold(i32::from(alteration), |sum, c| {
                sum + if c == '♯' { 1 } else { -1 }
            });
        Some(Target {
            midi,
            degree: base.degree,
            note_name: training_music::spelled_note_name(
                i32::from(midi),
                &spelling[..1],
                accidental,
            ),
            alteration: Some(alteration),
        })
    }
}
