use super::*;

#[test]
fn automatic_recovery_stops_after_three_admissions_and_resets_on_success_or_epoch() {
    let mut budget=AutomaticRecoveryBudget::default();
    for serial in 1..=3 {
        assert!(budget.permits(7));budget.admitted(7,serial);
        budget.finished(7,serial,true);
    }
    assert!(!budget.permits(7),"a fourth automatic recovery was permitted");
    assert!(budget.permits(8),"a different project inherited the failed streak");
    budget.finished(7,99,true); // successful manual reload
    assert!(budget.permits(7));
    for serial in 4..=6 {budget.admitted(7,serial);budget.finished(7,serial,false);}
    assert!(!budget.permits(7));
    budget.reset(7); // successful normal Open or admitted Play
    assert!(budget.permits(7));
    for serial in 7..=9 {budget.admitted(7,serial);}
    assert!(!budget.permits(7));
    budget.admitted(8,10);
    assert!(budget.permits(8));
}

#[test]
fn helper_eof_and_broken_pipe_request_recovery_but_protocol_refusals_do_not() {
    for error in [anyhow::Error::from(HelperEof),
        anyhow::Error::from(std::io::Error::from(std::io::ErrorKind::BrokenPipe))] {
        assert!(matches!(transport_failure_event(7,&error,Some(2.5)),Event::HelperExited(7,ref notice,Some(position),_)
            if position==2.5 && *notice==HelperEof.to_string() && !notice.contains("os error")));
    }
    assert!(matches!(transport_failure_event(7,&anyhow::anyhow!("malformed protocol"),None),Event::TransportFailed(7,_)));
}

#[test]
fn stale_load_status_is_discarded_before_telemetry_and_inventory() {
    let (sender,replies)=mpsc::channel();
    let latest=AtomicU64::new(8);let alive=AtomicBool::new(true);let handoff=AtomicU64::new(0);
    let mut pending=None;
    let mut stale=serde_json::json!({"protocol":1,"ok":true,"loadId":7,"graphGeneration":4,
        "duration":30,"position":12,"playing":true,"laneIds":["previous-song"],
        "deviceInventory":{"mustNeverBeAdmitted":true}});
    let mut current=serde_json::json!({"protocol":1,"ok":true,"loadId":8,"graphGeneration":5,
        "duration":30,"position":0,"playing":false,"laneIds":["current-song"]});
    for packet in [&mut stale,&mut current] {
        for (key,value) in serde_json::json!({"cueGeneration":0,"cueStartHostNs":"0","cueEndHostNs":"0",
            "cueNowHostNs":"0","cueActive":false,"cueOutputLatencyMs":0,"cueNotes":[]}).as_object().unwrap() {
            packet[key]=value.clone();
        }
    }
    sender.send(Ok(stale)).unwrap();sender.send(Ok(current.clone())).unwrap();
    let value=read_inventory_reply_checked_fenced(&replies,8,&latest,&alive,&handoff,
        Duration::from_millis(100),&mut pending,ReadFence::Project(Some(8)),|value| {
            assert_eq!(value["loadId"],8,"stale status reached receipt validation");Ok(())
        },|_,_,_|panic!("stale inventory was admitted")).unwrap();
    assert_eq!(value,current);assert!(pending.is_none());
    let status=Status::parse(&value).unwrap();
    assert_eq!(status.position,0.);assert_eq!(status.lane_ids,["current-song"]);
}

#[test]
fn missing_load_identity_and_session_generation_fail_closed() {
    for packet in [serde_json::json!({"ok":true,"graphGeneration":1}),
                   serde_json::json!({"ok":true,"loadId":8})] {
        let (sender,replies)=mpsc::channel();sender.send(Ok(packet)).unwrap();
        assert!(read_inventory_reply_checked_fenced(&replies,8,&AtomicU64::new(8),
            &AtomicBool::new(true),&AtomicU64::new(0),Duration::from_millis(100),
            &mut None,ReadFence::Project(Some(8)),|_|Ok(()),|_,_,_|Ok(())).is_err());
    }
}
