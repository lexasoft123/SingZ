use super::*;
use crate::{
    microphone, training_capture, training_lock as lock,
    training_run::Run,
    training_scoring::{self as scoring, Observation, Window},
    training_session::Session,
};
use serde::Deserialize;
use serde_json::{Value, json};

pub(crate) fn config(value: &Value) -> Config {
    let number = |value: &Value| value.as_u64().unwrap() as u8;
    Config {
        tonic: number(&value["key"]["tonicPc"]),
        minor: value["key"]["mode"] == "minor",
        low: number(&value["range"]["lowMidi"]),
        high: number(&value["range"]["highMidi"]),
        length: value["length"].as_u64().unwrap() as usize,
        seed: value["seed"].as_str().unwrap().into(),
        melody_length: value.get("melodyLength").map(number),
        melody_level: value
            .get("melodyLevel")
            .map(|v| serde_json::from_value(v.clone()).unwrap()),
        harmonic_scale: value["minorScaleForm"] == "harmonic",
        ..Default::default()
    }
    .select_melody(true)
    .unwrap()
}

fn target(note: &Target) -> Value {
    json!([note.midi, note.note_name, note.degree, note.alteration])
}

fn cue_fields(cue: &Cue) -> (&'static str, &'static str, &[u8]) {
    let purpose = match cue.purpose {
        Purpose::Context => "context",
        Purpose::Question => "question",
        Purpose::Answer => "answer",
    };
    (
        purpose,
        if cue.together { "together" } else { "sequence" },
        &cue.notes,
    )
}

#[test]
fn melody_generation_matches_electron() {
    let vectors: Vec<Value> = serde_json::from_str(include_str!(
        "../tests/fixtures/training-melody/generation.json"
    ))
    .unwrap();
    for vector in vectors {
        let config = config(&vector["config"]);
        let pool = melody::candidates(&config);
        assert_eq!(
            json!(pool.len()),
            vector["poolSize"],
            "pool size for {:?}",
            config
        );
        let targets: Vec<Vec<_>> = pool
            .iter()
            .map(|phrase| phrase.iter().map(target).collect())
            .collect();
        let digest = crate::project_store::fingerprint(&serde_json::to_vec(&targets).unwrap());
        assert_eq!(
            json!(digest),
            vector["poolSha256"],
            "pool order and spelling for {:?}",
            config
        );
        let session = Session::new(config.clone()).unwrap();
        assert_eq!(json!(session.id()), vector["sessionId"], "{config:?}");
        let prompts: Vec<_> = session
            .prompts()
            .iter()
            .map(|p| {
                assert_eq!(p.kind, Kind::Melody);
                assert_eq!(p.task, Task::Imitate);
                let notes: Vec<_> = p.targets.iter().map(target).collect();
                let cues: Vec<_> = p.cues.iter().map(cue_fields).collect();
                json!([notes, cues])
            })
            .collect();
        assert_eq!(json!(prompts), vector["prompts"], "{config:?}");
    }
}

#[test]
fn melody_requires_a_mic_and_imitation() {
    assert!(Config::default().select_melody(false).is_err());
    let mut setup = Config {
        task: Task::Identify,
        ..Default::default()
    }
    .select_melody(true)
    .unwrap();
    assert_eq!(setup.task, Task::Imitate);
    for task in [Task::Identify, Task::Find] {
        setup.task = task;
        assert!(generate(&setup).is_err());
    }
    setup.task = Task::Imitate;
    setup.melody_length = Some(4);
    assert!(generate(&setup).is_err());
    setup.melody_length = None;
    setup.low = 60;
    setup.high = 60;
    assert!(generate(&setup).is_err());
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExpectedWindow {
    target_index: usize,
    start_ms: f64,
    end_ms: f64,
}
impl From<ExpectedWindow> for Window {
    fn from(value: ExpectedWindow) -> Self {
        Self {
            index: value.target_index,
            start: value.start_ms,
            end: value.end_ms,
        }
    }
}

fn samples(value: &Value) -> Vec<Observation> {
    let samples: Vec<(f64, Option<f64>, f64)> = serde_json::from_value(value.clone()).unwrap();
    samples
        .into_iter()
        .map(|(at, midi, confidence)| Observation {
            at,
            midi,
            confidence,
            frequency: midi.map_or(0., |midi| 440. * 2f64.powf((midi - 69.) / 12.)),
        })
        .collect()
}

fn assert_score(result: &crate::training_session::TargetResult, expected: &Value) {
    let classification = serde_json::from_value(expected["classification"].clone()).unwrap();
    assert_eq!(
        result.index,
        expected["targetIndex"].as_u64().unwrap() as usize
    );
    assert_eq!(result.classification, classification);
    let metrics = &expected["metrics"];
    for (field, actual) in [
        ("medianCentsError", result.metrics.median_cents_error),
        ("stableHoldRatio", result.metrics.stable_hold_ratio),
        ("timeToSettleMs", result.metrics.time_to_settle_ms),
        ("voicedCoverage", result.metrics.voiced_coverage),
        ("detectedMidi", result.metrics.detected_midi),
    ] {
        assert_eq!(
            actual,
            metrics[field].as_f64(),
            "{field} for target {}",
            result.index
        );
    }
}

#[test]
fn melody_scoring_and_lock_match_electron() {
    let vectors: Value = serde_json::from_str(include_str!(
        "../tests/fixtures/training-melody/scoring.json"
    ))
    .unwrap();
    let config = config(&vectors["config"]);
    let prompt = &generate(&config).unwrap()[0];
    let range = Some((config.low, config.high));
    let windows: Vec<ExpectedWindow> = serde_json::from_value(vectors["windows"].clone()).unwrap();
    let windows: Vec<_> = windows.into_iter().map(Window::from).collect();
    for case in vectors["cases"].as_array().unwrap() {
        let results = scoring::score(
            prompt,
            &windows,
            &samples(&case["samples"]),
            range,
            Default::default(),
        )
        .unwrap();
        let expected = case["expected"].as_array().unwrap();
        assert_eq!(results.len(), expected.len(), "{}", case["label"]);
        for (result, expected) in results.iter().zip(expected) {
            assert_score(result, expected);
        }
    }
    let hold = lock::target_hold_ms(prompt.kind);
    assert_eq!(Some(hold), vectors["lock"]["holdMs"].as_f64());
    let complete = &vectors["completed"];
    let window: ExpectedWindow = serde_json::from_value(complete["window"].clone()).unwrap();
    let result = scoring::completed_target(
        prompt,
        &[window.into()],
        &samples(&complete["samples"]),
        range,
        Default::default(),
        Some(hold),
    )
    .unwrap();
    assert_score(&result, &complete["expected"]);

    let mut continuity = lock::Continuity::default();
    let mut tracker = lock::Lock::new(10.);
    let mut actual = Vec::new();
    for sample in samples(&vectors["lock"]["samples"]) {
        let midi = continuity
            .update(
                sample.at,
                sample.frequency,
                sample.confidence,
                lock::MIN_CONFIDENCE,
            )
            .and_then(scoring::fractional_midi);
        let view = tracker
            .update_with_hold(
                sample.at,
                midi,
                sample.confidence,
                f64::from(prompt.targets[0].midi),
                lock::MIN_CONFIDENCE,
                hold,
            )
            .unwrap();
        let state = match view.state {
            lock::State::Waiting => "waiting",
            lock::State::Adjust => "adjust",
            lock::State::Holding => "holding",
            lock::State::Locked => "locked",
        };
        actual.push((
            midi.is_some(),
            state,
            view.progress_ms,
            view.centered,
            view.locked,
        ));
    }
    let expected: Vec<(bool, String, f64, bool, bool)> =
        serde_json::from_value(vectors["lock"]["expected"].clone()).unwrap();
    assert_eq!(actual.len(), expected.len());
    for ((voiced, state, time, centered, locked), expected) in actual.into_iter().zip(expected) {
        assert_eq!(
            (voiced, state, time, centered, locked),
            (
                expected.0,
                expected.1.as_str(),
                expected.2,
                expected.3,
                expected.4
            )
        );
    }
}

#[test]
fn melody_cue_timing_matches_electron_phrase_onsets() {
    let vectors: Vec<Value> =
        serde_json::from_str(include_str!("../tests/fixtures/training-melody/cues.json")).unwrap();
    let milliseconds = |seconds: f32| (seconds * 1000.).round() as u64;
    for case in vectors {
        let config = config(&case["config"]);
        let mut run = Run::new(config.clone(), 0, 0.65, 10.).unwrap();
        let prompt = run.displayed_prompt();
        assert!(!prompt.needs_target_reference(true));
        let references = prompt.references(true);
        let grid = prompt.melody_grid(&config).unwrap();
        let rows: Vec<(i32, f64, Option<String>)> =
            serde_json::from_value(case["grid"]["rows"].clone()).unwrap();
        let dots: Vec<(f64, f64, Option<i16>)> =
            serde_json::from_value(case["grid"]["dots"].clone()).unwrap();
        assert_eq!(
            grid.rows
                .into_iter()
                .map(|row| (row.midi, row.y, row.label))
                .collect::<Vec<_>>(),
            rows
        );
        assert_eq!(
            grid.notes
                .into_iter()
                .map(|dot| (dot.x, dot.y, dot.interval))
                .collect::<Vec<_>>(),
            dots
        );
        let targets: Vec<_> = prompt
            .melody_reference_targets()
            .map(|index| index.map_or(-1, |i| i as i32))
            .collect();
        assert_eq!(json!(targets), case["targetIndexes"]);
        for (reference, expected) in references
            .iter()
            .zip(case["references"].as_array().unwrap())
        {
            let (purpose, articulation, notes) = cue_fields(&reference.cue);
            assert_eq!(
                json!([
                    purpose,
                    articulation,
                    notes,
                    milliseconds(reference.duration_seconds)
                ]),
                *expected
            );
        }
        let mic = microphone::View {
            phase: microphone::Phase::Live,
            owner: training_capture::TRAINING_OWNER,
            generation: 1,
            sequence: 1,
            capture_host_ns: 1_000_000_000,
            clarity: 1.,
            ..Default::default()
        };
        let plan = run.tick(&mic).unwrap().unwrap();
        assert_eq!(
            plan.cues,
            references.iter().map(|r| r.cue.clone()).collect::<Vec<_>>()
        );
        assert_eq!(Some(plan.countdown), case["countdown"].as_f64());
        assert_eq!(
            milliseconds(plan.timing.sequence_gap),
            case["sequenceGapMs"].as_u64().unwrap()
        );
        assert_eq!(
            milliseconds(plan.timing.answer_gap),
            case["answerGapMs"].as_u64().unwrap()
        );
        let mut cursor = 0;
        let mut voices = Vec::new();
        for (index, reference) in references.iter().enumerate() {
            let duration = milliseconds(reference.duration_seconds);
            let starts = reference
                .cue
                .notes
                .iter()
                .enumerate()
                .map(|(i, note)| {
                    let offset = if reference.cue.together {
                        0
                    } else {
                        i as u64 * (duration + milliseconds(plan.timing.sequence_gap))
                    };
                    [
                        u64::from(*note),
                        cursor + offset,
                        cursor + offset + duration,
                    ]
                })
                .collect::<Vec<_>>();
            cursor = starts.last().unwrap()[2];
            if index == 0 {
                cursor += case["contextGapMs"].as_u64().unwrap();
                // The single-duration transport makes the context chord shorter,
                // but the first answer still starts at the same instant.
                assert_eq!(
                    cursor,
                    milliseconds(plan.timing.note_duration) + milliseconds(plan.timing.context_gap)
                );
            } else {
                assert_eq!(duration, milliseconds(plan.timing.note_duration));
                if index + 1 < references.len() {
                    cursor += milliseconds(plan.timing.answer_gap);
                }
            }
            voices.push(starts);
        }
        assert_eq!(json!(voices), case["voices"]);
        assert_eq!(json!(cursor), case["totalMs"]);
        assert_eq!(
            json!(crate::training_run::target_gap_ns(Kind::Melody) / 1_000_000),
            case["nextTargetGapMs"]
        );
        assert_eq!(
            json!(crate::training_run::TARGET_COMPLETION_HOLD_MS),
            case["completionHoldMs"]
        );
    }
}
