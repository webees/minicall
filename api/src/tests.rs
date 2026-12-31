use super::*;

#[test]
fn turn_tls_accepts_boolean_settings() {
    assert!(parse_turn_tls(" Yes "));
    assert!(!parse_turn_tls("0"));
}

#[test]
#[should_panic(expected = "invalid TURN_TLS")]
fn turn_tls_rejects_typos() {
    parse_turn_tls("enabled");
}

#[test]
fn limits_allow_zero_reserved_connections() {
    let mut config = cfg();
    config.reserved_connections = 0;
    config.validate();
    let limiter = ConnectionLimiter::new(&config);
    assert_eq!(limiter.max_pending, config.max_connections);
}

#[test]
#[should_panic(expected = "RESERVED_CONNECTIONS must be less")]
fn limits_reject_no_pending_capacity() {
    let mut config = cfg();
    config.reserved_connections = config.max_connections;
    config.validate();
}

fn cfg() -> Config {
    Config {
        bind: "127.0.0.1:0".parse().unwrap(),
        turn_secret: "secret".into(),
        turn_host: "localhost".into(),
        turn_tls: false,
        turn_ttl_secs: 600,
        max_rooms: 20,
        max_failures: 5,
        failure_window_secs: 86400,
        ban_secs: 86400,
        max_ip_states: 10000,
        max_connections: 256,
        max_connections_per_ip: 4,
        reserved_connections: 40,
        auth_timeout_secs: 3,
        trusted_proxy: None,
        max_creates_per_minute: 10,
        max_joins_per_minute: 30,
        max_global_creates_per_minute: 20,
    }
}

fn core() -> Core {
    Core {
        rooms: HashMap::new(),
        devices: HashMap::new(),
        direct: HashMap::new(),
        ips: HashMap::new(),
        global_creates: VecDeque::new(),
        metrics: Arc::new(Metrics::default()),
    }
}

fn app(cfg: Config) -> App {
    let cfg = Arc::new(cfg);
    let metrics = Arc::new(Metrics::default());
    App {
        reports: Arc::new(Reports::new(None)),
        core: Arc::new(Mutex::new(Core {
            rooms: HashMap::new(),
            devices: HashMap::new(),
            direct: HashMap::new(),
            ips: HashMap::new(),
            global_creates: VecDeque::new(),
            metrics: metrics.clone(),
        })),
        cfg: cfg.clone(),
        next_id: Arc::new(AtomicU64::new(1)),
        metrics,
        connections: Arc::new(ConnectionLimiter::new(&cfg)),
    }
}

fn tx() -> Tx {
    mpsc::channel(64).0
}

fn hash(seed: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(seed.as_bytes());
    hex::encode(hasher.finalize())
}

#[test]
fn direct_calls_require_recipient_consent_and_expire() {
    let cfg = cfg();
    let mut core = core();
    let ip = "127.0.0.1".parse().unwrap();
    let caller = "A".repeat(16);
    let callee = "B".repeat(16);
    let mut receivers = Vec::new();
    for (id, number) in [(1, &caller), (2, &callee)] {
        let (tx, rx) = mpsc::channel(8);
        receivers.push(rx);
        core.devices.insert(
            number.clone(),
            Device {
                peer: Peer { id, tx },
                key: String::new(),
                call: None,
                last_ring: None,
            },
        );
    }
    let now = Instant::now();
    let call = core.dial(&cfg, ip, &caller, callee.clone(), now).unwrap();
    assert!(matches!(
        core.create_room(&cfg, ip, 3, tx(), &hash("invite"), now),
        Err(ServerMsg::RoomFull)
    ));
    let other_ip = "192.0.2.10".parse().unwrap();
    assert_eq!(
        core.dial(&cfg, other_ip, &callee, caller.clone(), now),
        Err("busy")
    );
    assert!(!core.ips.contains_key(&other_ip));
    core.answer(&cfg, &call, &caller);
    assert!(core.rooms[&call].guest.is_none());
    assert_eq!(core.rooms[&call].turn_expires, 0);
    assert!(core
        .join_room(
            &cfg,
            ip,
            Peer { id: 3, tx: tx() },
            &call,
            &hash("guest"),
            now
        )
        .is_err());
    core.answer(&cfg, &call, &callee);
    assert!(matches!(
        core.create_room(&cfg, ip, 3, tx(), &hash("invite"), now),
        Err(ServerMsg::RoomFull)
    ));
    assert!(core.rooms[&call].turn_expires > unix_seconds());
    core.hangup(&call, "ended");
    assert_eq!(
        core.dial(&cfg, ip, &caller, callee.clone(), now),
        Err("limited")
    );
    let later = now + Duration::from_secs(5);
    let next = core.dial(&cfg, ip, &caller, callee.clone(), later).unwrap();
    core.direct.get_mut(&next).unwrap().deadline = now;
    core.answer(&cfg, &next, &callee);
    assert!(core.rooms.is_empty() && core.direct.is_empty());
    assert!(core.devices.values().all(|device| device.call.is_none()));
}

#[test]
fn report_limits_expire_and_are_independent_of_calls() {
    let mut limits = ReportLimit::default();
    let local = IpAddr::from([127, 0, 0, 1]);
    let other = IpAddr::from([127, 0, 0, 2]);
    assert!(limits.allow(local, 1, 2));
    assert!(!limits.allow(local, 1, 2));
    assert!(limits.allow(other, 1, 2));
    assert!(!limits.allow(IpAddr::from([127, 0, 0, 3]), 1, 2));
    limits.0.front_mut().unwrap().1 -= RATE_WINDOW;
    assert!(limits.allow(local, 1, 2));
}

#[test]
fn verifier_is_stable_and_domain_separated() {
    let h = "a".repeat(64);
    let v = verifier(&h);
    assert!(is_hex_64(&v));
    assert_ne!(v, verifier(&"b".repeat(64)));
}

#[test]
fn malformed_h_is_rejected() {
    assert!(!is_hex_64("short"));
    assert!(!is_hex_64(&"g".repeat(64)));
    assert!(is_hex_64(&"0".repeat(64)));
}

#[test]
fn websocket_origin_must_match_host_and_scheme() {
    let mut headers = HeaderMap::new();
    headers.insert(header::HOST, "voice.example".parse().unwrap());
    headers.insert(header::ORIGIN, "https://voice.example".parse().unwrap());
    headers.insert("x-forwarded-proto", "https".parse().unwrap());
    assert!(same_origin(&headers, true));
    assert!(!same_origin(&headers, false));
    headers.insert(header::ORIGIN, "https://evil.example".parse().unwrap());
    assert!(!same_origin(&headers, true));
    headers.remove("x-forwarded-proto");
    headers.insert(header::ORIGIN, "http://voice.example".parse().unwrap());
    assert!(same_origin(&headers, true));
}

#[test]
fn forwarded_for_is_only_trusted_from_configured_proxy() {
    let mut headers = HeaderMap::new();
    headers.insert(
        "x-forwarded-for",
        "198.51.100.7, 203.0.113.9".parse().unwrap(),
    );
    let peer: SocketAddr = "203.0.113.10:40000".parse().unwrap();
    assert_eq!(
        client_ip(&headers, peer, Some("172.31.0.3".parse().unwrap())),
        "203.0.113.10".parse::<IpAddr>().unwrap()
    );
    let proxy_peer: SocketAddr = "172.31.0.3:40000".parse().unwrap();
    assert_eq!(
        client_ip(&headers, proxy_peer, Some("172.31.0.3".parse().unwrap())),
        "198.51.100.7".parse::<IpAddr>().unwrap()
    );
    assert_eq!(
        client_ip(&headers, proxy_peer, None),
        "172.31.0.3".parse::<IpAddr>().unwrap()
    );
}

#[test]
fn ipv6_addresses_share_a_64_bit_rate_limit_bucket() {
    let first: IpAddr = "2001:db8:1:2::1".parse().unwrap();
    let second: IpAddr = "2001:db8:1:2:ffff::1".parse().unwrap();
    let other: IpAddr = "2001:db8:1:3::1".parse().unwrap();
    assert_eq!(normalize_ip(first), normalize_ip(second));
    assert_ne!(normalize_ip(first), normalize_ip(other));
    assert_eq!(
        normalize_ip("::ffff:192.0.2.1".parse().unwrap()),
        "192.0.2.1".parse::<IpAddr>().unwrap()
    );
}

#[test]
fn security_counters_track_room_lifecycle() {
    let cfg = cfg();
    let mut core = core();
    let now = Instant::now();
    let host: IpAddr = "10.0.9.1".parse().unwrap();
    let guest: IpAddr = "10.0.9.2".parse().unwrap();
    let h = hash("metrics");
    let (host_tx, _host_rx) = mpsc::channel(4);
    let room = core
        .create_room(&cfg, host, 1, host_tx, &h, now)
        .expect("room");
    assert_eq!(room.len(), 8);
    assert!(room.bytes().all(|b| ROOM_ALPHABET.contains(&b)));
    core.join_room(&cfg, guest, Peer { id: 2, tx: tx() }, &room, &h, now)
        .expect("join");
    assert_eq!(core.metrics.rooms_created.load(Ordering::Relaxed), 1);
    assert_eq!(core.metrics.joins.load(Ordering::Relaxed), 1);
    core.dissolve_room(&room);
    assert_eq!(core.metrics.rooms_dissolved.load(Ordering::Relaxed), 1);
}

#[test]
fn mute_state_is_relayed_to_other_peer() {
    let cfg = cfg();
    let mut core = core();
    let now = Instant::now();
    let (host_tx, mut host_rx) = mpsc::channel(PEER_QUEUE_CAPACITY);
    let (guest_tx, mut guest_rx) = mpsc::channel(PEER_QUEUE_CAPACITY);
    let h = hash("mute");
    let room = core
        .create_room(&cfg, "10.0.10.1".parse().unwrap(), 1, host_tx, &h, now)
        .expect("room");
    core.join_room(
        &cfg,
        "10.0.10.2".parse().unwrap(),
        Peer {
            id: 2,
            tx: guest_tx,
        },
        &room,
        &h,
        now,
    )
    .expect("join");
    core.relay_mute(&room, 1, true);
    assert!(matches!(
        guest_rx.try_recv(),
        Ok(ServerMsg::Mute { muted: true })
    ));
    while host_rx.try_recv().is_ok() {}
    core.relay_mute(&room, 2, false);
    assert!(matches!(
        host_rx.try_recv(),
        Ok(ServerMsg::Mute { muted: false })
    ));
}

#[test]
fn signals_leave_queue_headroom_for_control_messages() {
    let cfg = cfg();
    let mut core = core();
    let now = Instant::now();
    let (host_tx, mut host_rx) = mpsc::channel(PEER_QUEUE_CAPACITY);
    let (guest_tx, _guest_rx) = mpsc::channel(PEER_QUEUE_CAPACITY);
    let h = hash("headroom");
    let room = core
        .create_room(
            &cfg,
            "10.0.10.1".parse().unwrap(),
            1,
            host_tx.clone(),
            &h,
            now,
        )
        .expect("room");
    core.join_room(
        &cfg,
        "10.0.10.2".parse().unwrap(),
        Peer {
            id: 2,
            tx: guest_tx,
        },
        &room,
        &h,
        now,
    )
    .expect("join");
    assert!(matches!(
        host_rx.try_recv(),
        Ok(ServerMsg::GuestJoined { .. })
    ));

    while host_tx.capacity() > SIGNAL_QUEUE_RESERVE {
        core.relay(&room, 2, Value::Null);
    }
    assert_eq!(
        core.metrics.signals_relayed.load(Ordering::Relaxed),
        (PEER_QUEUE_CAPACITY - SIGNAL_QUEUE_RESERVE) as u64
    );
    core.relay(&room, 2, Value::Null);
    assert_eq!(core.metrics.signals_dropped.load(Ordering::Relaxed), 1);
    core.guest_left(&room, 2);

    for _ in 0..(PEER_QUEUE_CAPACITY - SIGNAL_QUEUE_RESERVE) {
        assert!(matches!(host_rx.try_recv(), Ok(ServerMsg::Signal { .. })));
    }
    assert!(matches!(host_rx.try_recv(), Ok(ServerMsg::GuestLeft)));
}

#[test]
fn failures_ban_on_fifth_within_window() {
    let cfg = cfg();
    let now = Instant::now();
    let mut state = IpState::default();
    for _ in 0..4 {
        assert!(!state.record_failure(now, &cfg));
    }
    assert!(state.record_failure(now, &cfg));
    assert!(state.is_banned(now));
}

#[test]
fn turn_credentials_are_scoped_by_role_and_room() {
    let host = ice_servers(
        &Config {
            turn_host: "turn.example".into(),
            turn_tls: true,
            ..cfg()
        },
        "1234",
        "host",
        1_700_000_000,
    );
    let guest = ice_servers(&cfg(), "1234", "guest", 1_700_000_000);
    assert_eq!(host.len(), 2);
    assert_eq!(host[1].username.as_deref(), Some("1700000000:1234:host"));
    assert_eq!(guest[1].username.as_deref(), Some("1700000000:1234:guest"));
    assert_ne!(host[1].credential, guest[1].credential);
    assert!(host[1].urls.iter().any(|u| u.starts_with("turns:")));
}

#[test]
fn one_hosted_room_per_ip_replaces_waiting_room() {
    let cfg = cfg();
    let mut core = core();
    let ip: IpAddr = "10.0.0.1".parse().unwrap();
    let now = Instant::now();
    let h = hash("room");
    let first = core
        .create_room(&cfg, ip, 1, tx(), &h, now)
        .expect("first room");
    let second = core
        .create_room(&cfg, ip, 2, tx(), &h, now)
        .expect("second room");
    assert_ne!(first, second);
    assert!(!core.rooms.contains_key(&first));
    assert!(core.rooms.contains_key(&second));
}

#[test]
fn occupied_room_survives_shared_ip_creation_without_spending_a_create_slot() {
    let mut cfg = cfg();
    cfg.max_rooms = 1;
    cfg.max_creates_per_minute = 2;
    cfg.max_global_creates_per_minute = 2;
    let mut core = core();
    let now = Instant::now();
    let ip = "192.0.2.1".parse().unwrap();
    let secret = hash("invite");
    let (host_tx, _host_rx) = mpsc::channel(PEER_QUEUE_CAPACITY);
    let (guest_tx, mut guest_rx) = mpsc::channel(PEER_QUEUE_CAPACITY);
    let room = core
        .create_room(&cfg, ip, 1, host_tx, &secret, now)
        .unwrap();
    let guest = Peer {
        id: 2,
        tx: guest_tx,
    };
    core.join_room(&cfg, ip, guest, &room, &secret, now)
        .unwrap();
    assert!(matches!(
        core.create_room(&cfg, ip, 3, tx(), &secret, now),
        Err(ServerMsg::RoomFull)
    ));
    core.relay_mute(&room, 1, true);
    assert!(matches!(
        guest_rx.try_recv(),
        Ok(ServerMsg::Mute { muted: true })
    ));
    core.guest_left(&room, 2);
    core.create_room(&cfg, ip, 3, tx(), &secret, now)
        .expect("a waiting room can be reused at capacity");
}

#[test]
fn global_room_limit_is_enforced() {
    let cfg = cfg();
    let mut core = core();
    let now = Instant::now();
    let h = hash("room");
    for i in 0..20 {
        let ip: IpAddr = format!("10.0.1.{}", i + 1).parse().unwrap();
        core.create_room(&cfg, ip, i, tx(), &h, now)
            .expect("room under cap");
    }
    let extra: IpAddr = "10.0.2.1".parse().unwrap();
    assert!(matches!(
        core.create_room(&cfg, extra, 99, tx(), &h, now),
        Err(ServerMsg::ServerFull)
    ));
}

#[test]
fn wrong_secret_does_not_destroy_room_and_correct_secret_can_join() {
    let cfg = cfg();
    let mut core = core();
    let now = Instant::now();
    let h = hash("room");
    let host: IpAddr = "10.0.3.1".parse().unwrap();
    let guest: IpAddr = "10.0.3.2".parse().unwrap();
    let (host_tx, _host_rx) = mpsc::channel(4);
    let room = core
        .create_room(&cfg, host, 1, host_tx, &h, now)
        .expect("room");
    let err = core.join_room(
        &cfg,
        guest,
        Peer { id: 2, tx: tx() },
        &room,
        &hash("bad"),
        now,
    );
    assert!(matches!(
        err,
        Err(JoinError::BadCredentials { banned: false })
    ));
    assert!(core.rooms.contains_key(&room));
    let guest_ice = core
        .join_room(&cfg, guest, Peer { id: 3, tx: tx() }, &room, &h, now)
        .expect("correct secret still joins");
    assert!(guest_ice[1]
        .username
        .as_deref()
        .is_some_and(|name| name.ends_with(":guest")));
    assert!(core.rooms[&room].guest.is_some());
}

#[test]
fn room_turn_credentials_are_reused_and_role_scoped() {
    let cfg = cfg();
    let mut core = core();
    let now = Instant::now();
    let (host_tx, mut host_rx) = mpsc::channel(16);
    let h = hash("turn-reuse");
    let host: IpAddr = "10.0.3.10".parse().unwrap();
    let guest: IpAddr = "10.0.3.11".parse().unwrap();
    let room = core
        .create_room(&cfg, host, 1, host_tx, &h, now)
        .expect("room");
    let first = core
        .join_room(&cfg, guest, Peer { id: 2, tx: tx() }, &room, &h, now)
        .expect("first join");
    let mut host_username = None;
    while let Ok(message) = host_rx.try_recv() {
        if let ServerMsg::GuestJoined { ice_servers } = message {
            host_username = ice_servers[1].username.clone();
        }
    }
    core.guest_left(&room, 2);
    let second = core
        .join_room(&cfg, guest, Peer { id: 3, tx: tx() }, &room, &h, now)
        .expect("rejoin");
    assert_eq!(first[1].username, second[1].username);
    assert_ne!(host_username, second[1].username);
    assert_eq!(
        core.rooms[&room].turn_expires,
        second[1]
            .username
            .as_deref()
            .unwrap()
            .split(':')
            .next()
            .unwrap()
            .parse::<u64>()
            .unwrap()
    );
}

#[test]
fn failed_host_notification_does_not_claim_guest_slot() {
    let cfg = cfg();
    let mut core = core();
    let now = Instant::now();
    let verifier = hash("host");
    let (host_tx, host_rx) = mpsc::channel(1);
    host_tx.try_send(ServerMsg::GuestLeft).unwrap();
    let room = core
        .create_room(
            &cfg,
            "10.0.0.1".parse().unwrap(),
            1,
            host_tx,
            &verifier,
            now,
        )
        .unwrap();
    let join = |core: &mut Core| {
        core.join_room(
            &cfg,
            "10.0.0.2".parse().unwrap(),
            Peer { id: 2, tx: tx() },
            &room,
            &verifier,
            now,
        )
    };
    assert!(matches!(join(&mut core), Err(JoinError::RateLimited)));
    drop(host_rx);
    assert!(matches!(join(&mut core), Err(JoinError::Dissolved)));
    assert!(core.rooms[&room].guest.is_none());
    assert_eq!(core.metrics.joins.load(Ordering::Relaxed), 0);
}

#[test]
fn turn_refresh_waits_for_capacity_on_both_sides() {
    let cfg = cfg();
    let mut core = core();
    let now = Instant::now();
    let (host_tx, mut host_rx) = mpsc::channel(1);
    let (guest_tx, mut guest_rx) = mpsc::channel(1);
    let verifier = hash("queue");
    let room = core
        .create_room(
            &cfg,
            "10.0.0.1".parse().unwrap(),
            1,
            host_tx,
            &verifier,
            now,
        )
        .unwrap();
    core.join_room(
        &cfg,
        "10.0.0.2".parse().unwrap(),
        Peer {
            id: 2,
            tx: guest_tx,
        },
        &room,
        &verifier,
        now,
    )
    .unwrap();
    let expiry = core.rooms[&room].turn_expires;
    core.refresh_turn_credentials(&cfg, expiry);
    assert_eq!(core.rooms[&room].turn_expires, expiry);
    assert!(guest_rx.is_empty());
    assert!(matches!(
        host_rx.try_recv(),
        Ok(ServerMsg::GuestJoined { .. })
    ));
    core.refresh_turn_credentials(&cfg, expiry);
    assert!(matches!(
        host_rx.try_recv(),
        Ok(ServerMsg::IceRefresh { .. })
    ));
    assert!(matches!(
        guest_rx.try_recv(),
        Ok(ServerMsg::IceRefresh { .. })
    ));
}

#[test]
fn turn_credentials_refresh_before_expiry() {
    let cfg = cfg();
    let mut core = core();
    let now = Instant::now();
    let (host_tx, mut host_rx) = mpsc::channel(16);
    let (guest_tx, mut guest_rx) = mpsc::channel(16);
    let h = hash("turn-refresh");
    let host: IpAddr = "10.0.3.20".parse().unwrap();
    let guest: IpAddr = "10.0.3.21".parse().unwrap();
    let room = core
        .create_room(&cfg, host, 1, host_tx, &h, now)
        .expect("room");
    core.join_room(
        &cfg,
        guest,
        Peer {
            id: 2,
            tx: guest_tx,
        },
        &room,
        &h,
        now,
    )
    .expect("join");
    core.rooms.get_mut(&room).unwrap().turn_expires = 300;

    core.refresh_turn_credentials(&cfg, 250);

    let host_username = loop {
        match host_rx.try_recv() {
            Ok(ServerMsg::GuestJoined { .. }) => {}
            Ok(ServerMsg::IceRefresh { ice_servers }) => {
                break ice_servers[1].username.clone();
            }
            Ok(_) => {}
            Err(_) => panic!("missing host refresh"),
        }
    };
    let guest_username = loop {
        match guest_rx.try_recv() {
            Ok(ServerMsg::IceRefresh { ice_servers }) => {
                break ice_servers[1].username.clone();
            }
            Ok(_) => {}
            Err(_) => panic!("missing guest refresh"),
        }
    };
    assert!(host_username
        .as_deref()
        .is_some_and(|name| name.starts_with("850:") && name.ends_with(":host")));
    assert!(guest_username
        .as_deref()
        .is_some_and(|name| name.starts_with("850:") && name.ends_with(":guest")));
    assert_eq!(core.rooms[&room].turn_expires, 850);

    core.refresh_turn_credentials(&cfg, 251);
    assert!(host_rx.try_recv().is_err());
    assert!(guest_rx.try_recv().is_err());
}

#[test]
fn missing_room_does_not_count_as_password_failure() {
    let cfg = cfg();
    let mut core = core();
    let now = Instant::now();
    let guest: IpAddr = "10.0.4.1".parse().unwrap();
    let err = core.join_room(
        &cfg,
        guest,
        Peer { id: 1, tx: tx() },
        "AAAAAAAA",
        &hash("bad"),
        now,
    );
    assert!(matches!(err, Err(JoinError::Dissolved)));
    let state = core.ips.get(&guest).expect("rate state");
    assert!(state.failures.is_empty());
}

#[test]
fn ip_state_cap_bounds_memory() {
    let mut cfg = cfg();
    cfg.max_ip_states = 1;
    let mut core = core();
    let now = Instant::now();
    let first: IpAddr = "10.0.8.1".parse().unwrap();
    let second: IpAddr = "10.0.8.2".parse().unwrap();
    core.create_room(&cfg, first, 1, tx(), &hash("room"), now)
        .expect("first state");
    assert!(matches!(
        core.create_room(&cfg, second, 2, tx(), &hash("room"), now),
        Err(ServerMsg::RateLimited)
    ));
    assert_eq!(core.ips.len(), 1);
}

#[test]
fn ip_state_cap_fails_closed_without_destroying_rooms() {
    let mut cfg = cfg();
    cfg.max_ip_states = 1;
    let mut core = core();
    let now = Instant::now();
    let host: IpAddr = "10.0.7.1".parse().unwrap();
    let guest: IpAddr = "10.0.7.2".parse().unwrap();
    let h = hash("room");
    let (host_tx, _host_rx) = mpsc::channel(4);
    let room = core
        .create_room(&cfg, host, 1, host_tx, &h, now)
        .expect("room");
    let result = core.join_room(
        &cfg,
        guest,
        Peer { id: 2, tx: tx() },
        &room,
        &hash("wrong"),
        now,
    );
    assert!(matches!(result, Err(JoinError::RateLimited)));
    assert!(core.rooms.contains_key(&room));
}

#[test]
fn connection_cap_and_metrics_render() {
    let app = app(Config {
        max_connections: 1,
        max_connections_per_ip: 1,
        reserved_connections: 0,
        ..cfg()
    });
    let ip: IpAddr = "10.0.0.1".parse().unwrap();
    let guard = ConnectionGuard::acquire(&app, ip).expect("first connection");
    assert!(ConnectionGuard::acquire(&app, "10.0.0.2".parse().unwrap()).is_none());
    assert!(app
        .metrics
        .render(0, 0)
        .contains("mimiim_active_connections 1\n"));
    drop(guard);
    assert_eq!(app.metrics.active_connections.load(Ordering::Relaxed), 0);
    assert!(ConnectionGuard::acquire(&app, ip).is_some());
}

#[test]
fn connection_limits_are_per_ip_and_reserve_authenticated_capacity() {
    let per_ip = app(Config {
        max_connections: 10,
        max_connections_per_ip: 2,
        reserved_connections: 0,
        ..cfg()
    });
    let ip1: IpAddr = "10.0.0.1".parse().unwrap();
    let ip2: IpAddr = "10.0.0.2".parse().unwrap();
    let first = ConnectionGuard::acquire(&per_ip, ip1).unwrap();
    let second = ConnectionGuard::acquire(&per_ip, ip1).unwrap();
    assert!(ConnectionGuard::acquire(&per_ip, ip1).is_none());
    assert!(ConnectionGuard::acquire(&per_ip, ip2).is_some());
    drop(first);
    drop(second);

    let reserved = app(Config {
        max_connections: 3,
        max_connections_per_ip: 1,
        reserved_connections: 2,
        ..cfg()
    });
    let mut first = ConnectionGuard::acquire(&reserved, ip1).unwrap();
    assert!(ConnectionGuard::acquire(&reserved, ip2).is_none());
    first.authenticate();
    let mut second = ConnectionGuard::acquire(&reserved, ip2).unwrap();
    second.authenticate();
    let third = ConnectionGuard::acquire(&reserved, "10.0.0.3".parse().unwrap()).unwrap();
    assert!(ConnectionGuard::acquire(&reserved, "10.0.0.4".parse().unwrap()).is_none());
    drop(third);
}

#[test]
fn create_and_join_rate_limits_bound_abuse() {
    let mut cfg = cfg();
    cfg.max_creates_per_minute = 2;
    cfg.max_global_creates_per_minute = 3;
    cfg.max_joins_per_minute = 2;
    let mut core = core();
    let now = Instant::now();
    let h = hash("rate");
    let host1: IpAddr = "10.1.0.1".parse().unwrap();
    let host2: IpAddr = "10.1.0.2".parse().unwrap();
    let host3: IpAddr = "10.1.0.3".parse().unwrap();
    core.create_room(&cfg, host1, 1, tx(), &h, now)
        .expect("first create");
    core.create_room(&cfg, host1, 2, tx(), &h, now)
        .expect("second create");
    assert!(matches!(
        core.create_room(&cfg, host1, 3, tx(), &h, now),
        Err(ServerMsg::RateLimited)
    ));
    core.create_room(&cfg, host2, 4, tx(), &h, now)
        .expect("third create fills global budget");
    assert!(matches!(
        core.create_room(&cfg, host3, 5, tx(), &h, now),
        Err(ServerMsg::RateLimited)
    ));

    let guest: IpAddr = "10.1.0.4".parse().unwrap();
    for _ in 0..2 {
        assert!(matches!(
            core.join_room(&cfg, guest, Peer { id: 10, tx: tx() }, "MISSING1", &h, now,),
            Err(JoinError::Dissolved)
        ));
    }
    assert!(matches!(
        core.join_room(&cfg, guest, Peer { id: 10, tx: tx() }, "MISSING1", &h, now,),
        Err(JoinError::RateLimited)
    ));
}

#[test]
fn fifth_failure_bans_and_blocks_new_rooms() {
    let cfg = cfg();
    let mut core = core();
    let now = Instant::now();
    let guest: IpAddr = "10.0.5.1".parse().unwrap();
    let bad = hash("bad");
    let mut rooms = Vec::new();
    let own_room = core
        .create_room(&cfg, guest, 99, tx(), &hash("own"), now)
        .expect("hosted room");
    for i in 0..5 {
        let host: IpAddr = format!("10.0.6.{}", i + 1).parse().unwrap();
        let good = hash(&format!("good-{i}"));
        let room = core
            .create_room(&cfg, host, i + 1, tx(), &good, now)
            .expect("room");
        rooms.push(room.clone());
        let result = core.join_room(
            &cfg,
            guest,
            Peer {
                id: i + 10,
                tx: tx(),
            },
            &room,
            &bad,
            now,
        );
        if i < 4 {
            assert!(matches!(
                result,
                Err(JoinError::BadCredentials { banned: false })
            ));
        } else {
            assert!(matches!(
                result,
                Err(JoinError::BadCredentials { banned: true })
            ));
        }
    }
    assert!(matches!(
        core.create_room(&cfg, guest, 99, tx(), &hash("new"), now),
        Err(ServerMsg::Banned)
    ));
    assert!(rooms.iter().all(|room| core.rooms.contains_key(room)));
    assert!(core.rooms.contains_key(&own_room));
}

#[test]
fn message_budget_limits_bursts_and_resets_per_window() {
    let start = Instant::now();
    let mut budget = MessageBudget {
        window: start,
        count: 0,
    };
    for _ in 0..MAX_CLIENT_MESSAGES {
        assert!(budget.allow(start));
    }
    assert!(!budget.allow(start));
    assert!(budget.allow(start + Duration::from_secs(10)));
}
