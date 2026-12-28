use std::{
    collections::{HashMap, VecDeque},
    env, fs,
    net::{IpAddr, Ipv6Addr, SocketAddr},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use axum::{
    body::Bytes,
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        ConnectInfo, State,
    },
    http::{header, HeaderMap, StatusCode},
    response::IntoResponse,
    routing::get,
    Router,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use futures_util::{
    stream::{SplitSink, SplitStream},
    SinkExt, StreamExt,
};
use hmac::{Hmac, Mac};
use rand::Rng;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha1::Sha1;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tokio::{
    sync::{mpsc, oneshot, watch, Mutex, Semaphore},
    time::timeout,
};
use tracing::info;

type Tx = mpsc::Sender<ServerMsg>;
type HmacSha1 = Hmac<Sha1>;
const RATE_WINDOW: Duration = Duration::from_secs(60);
const PEER_QUEUE_CAPACITY: usize = 64;
const SIGNAL_QUEUE_RESERVE: usize = 8;
const ROOM_ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";

#[derive(Clone)]
struct Config {
    bind: SocketAddr,
    turn_secret: String,
    turn_host: String,
    turn_tls: bool,
    turn_ttl_secs: u64,
    max_rooms: usize,
    max_failures: usize,
    failure_window_secs: u64,
    ban_secs: u64,
    max_ip_states: usize,
    max_connections: usize,
    max_connections_per_ip: usize,
    reserved_connections: usize,
    auth_timeout_secs: u64,
    trusted_proxy: Option<IpAddr>,
    max_creates_per_minute: usize,
    max_joins_per_minute: usize,
    max_global_creates_per_minute: usize,
}

#[derive(Clone)]
struct App {
    reports: Arc<Reports>,
    cfg: Arc<Config>,
    core: Arc<Mutex<Core>>,
    next_id: Arc<AtomicU64>,
    metrics: Arc<Metrics>,
    connections: Arc<ConnectionLimiter>,
}

struct Core {
    rooms: HashMap<String, Room>,
    devices: HashMap<String, Device>,
    direct: HashMap<String, Direct>,
    ips: HashMap<IpAddr, IpState>,
    global_creates: VecDeque<Instant>,
    metrics: Arc<Metrics>,
}

#[derive(Default)]
struct Metrics {
    active_connections: AtomicU64,
    pending_auth_connections: AtomicU64,
    connections_rejected: AtomicU64,
    origin_rejected: AtomicU64,
    rooms_created: AtomicU64,
    rooms_dissolved: AtomicU64,
    joins: AtomicU64,
    auth_failures: AtomicU64,
    bans: AtomicU64,
    banned_rejections: AtomicU64,
    room_full_rejections: AtomicU64,
    rate_limited: AtomicU64,
    server_full_rejections: AtomicU64,
    invalid_messages: AtomicU64,
    signals_relayed: AtomicU64,
    signals_dropped: AtomicU64,
}

impl Metrics {
    fn render(&self, active_rooms: usize, active_ip_states: usize) -> String {
        let read = |counter: &AtomicU64| counter.load(Ordering::Relaxed);
        [
            ("mimiim_active_rooms", active_rooms as u64),
            ("mimiim_active_connections", read(&self.active_connections)),
            (
                "mimiim_pending_auth_connections",
                read(&self.pending_auth_connections),
            ),
            ("mimiim_active_ip_states", active_ip_states as u64),
            (
                "mimiim_connections_rejected_total",
                read(&self.connections_rejected),
            ),
            ("mimiim_origin_rejected_total", read(&self.origin_rejected)),
            ("mimiim_rooms_created_total", read(&self.rooms_created)),
            ("mimiim_rooms_dissolved_total", read(&self.rooms_dissolved)),
            ("mimiim_joins_total", read(&self.joins)),
            ("mimiim_auth_failures_total", read(&self.auth_failures)),
            ("mimiim_bans_total", read(&self.bans)),
            (
                "mimiim_banned_rejections_total",
                read(&self.banned_rejections),
            ),
            (
                "mimiim_room_full_rejections_total",
                read(&self.room_full_rejections),
            ),
            ("mimiim_rate_limited_total", read(&self.rate_limited)),
            (
                "mimiim_server_full_rejections_total",
                read(&self.server_full_rejections),
            ),
            (
                "mimiim_invalid_messages_total",
                read(&self.invalid_messages),
            ),
            ("mimiim_signals_relayed_total", read(&self.signals_relayed)),
            ("mimiim_signals_dropped_total", read(&self.signals_dropped)),
        ]
        .into_iter()
        .map(|(name, value)| format!("{name} {value}\n"))
        .collect()
    }
}

struct Room {
    host_id: u64,
    host_ip: IpAddr,
    host_tx: Tx,
    guest: Option<Peer>,
    turn_expires: u64,
    verifier: String,
}

impl Room {
    fn peer_tx(&self, from: u64) -> Option<&Tx> {
        if self.host_id == from {
            self.guest.as_ref().map(|guest| &guest.tx)
        } else if self.guest.as_ref().is_some_and(|guest| guest.id == from) {
            Some(&self.host_tx)
        } else {
            None
        }
    }
}

struct Peer {
    id: u64,
    tx: Tx,
}

#[derive(Default)]
struct IpState {
    failures: VecDeque<Instant>,
    creates: VecDeque<Instant>,
    joins: VecDeque<Instant>,
    banned_until: Option<Instant>,
    hosted_room: Option<String>,
}

impl IpState {
    fn prune(&mut self, now: Instant, cfg: &Config) {
        let failure_window = Duration::from_secs(cfg.failure_window_secs);
        while self
            .failures
            .front()
            .is_some_and(|t| now.saturating_duration_since(*t) >= failure_window)
        {
            self.failures.pop_front();
        }
        if self.banned_until.is_some_and(|until| until <= now) {
            self.banned_until = None;
        }
        prune_queue(&mut self.creates, now, RATE_WINDOW);
        prune_queue(&mut self.joins, now, RATE_WINDOW);
    }

    fn is_banned(&self, now: Instant) -> bool {
        self.banned_until.is_some_and(|until| until > now)
    }

    fn record_failure(&mut self, now: Instant, cfg: &Config) -> bool {
        self.failures.push_back(now);
        if self.failures.len() >= cfg.max_failures {
            self.banned_until = Some(now + Duration::from_secs(cfg.ban_secs));
            self.failures.clear();
            true
        } else {
            false
        }
    }
}

fn prune_queue(queue: &mut VecDeque<Instant>, now: Instant, window: Duration) {
    while queue
        .front()
        .is_some_and(|time| now.saturating_duration_since(*time) >= window)
    {
        queue.pop_front();
    }
}

fn take_rate_slot(queue: &mut VecDeque<Instant>, now: Instant, limit: usize) -> bool {
    prune_queue(queue, now, RATE_WINDOW);
    if queue.len() >= limit {
        return false;
    }
    queue.push_back(now);
    true
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum ClientMsg {
    DiagnosticWatch,
    DiagnosticLogin { key: String },
    Hello,
    Login { key: String, signature: String },
    Dial { to: String },
    Accept { call: String },
    Hangup { call: String },
    Forward { call: String, data: Value },
    Mic { call: String, muted: bool },
    Create { h: String },
    Join { room: String, h: String },
    Signal { data: Value },
    Mute { muted: bool },
    End,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum ServerMsg {
    Challenge {
        nonce: String,
    },
    Online,
    Unavailable {
        reason: &'static str,
    },
    Ringing {
        call: String,
        key: String,
        incoming: bool,
    },
    Answered {
        call: String,
        ice_servers: Vec<IceServer>,
    },
    Ended {
        call: String,
        reason: &'static str,
    },
    Created {
        room: String,
    },
    Joined {
        room: String,
        ice_servers: Vec<IceServer>,
    },
    GuestJoined {
        ice_servers: Vec<IceServer>,
    },
    IceRefresh {
        ice_servers: Vec<IceServer>,
    },
    GuestLeft,
    Signal {
        data: Value,
    },
    Mute {
        muted: bool,
    },
    Dissolved,
    RoomFull,
    Banned,
    RateLimited,
    ServerFull,
    Error {
        message: String,
    },
}

#[derive(Debug, Clone, Serialize)]
struct IceServer {
    urls: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    username: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    credential: Option<String>,
}

#[derive(Debug)]
enum JoinError {
    Banned,
    Dissolved,
    RoomFull,
    RateLimited,
    BadCredentials { banned: bool },
}

fn env_or(name: &str, default: &str) -> String {
    env::var(name).unwrap_or_else(|_| default.to_string())
}

fn limit<T>(name: &str, default: T, minimum: T) -> T
where
    T: std::str::FromStr + Ord + std::fmt::Display,
{
    let Some(value) = env::var_os(name) else {
        return default;
    };
    value
        .to_str()
        .and_then(|raw| raw.parse().ok())
        .filter(|parsed| *parsed >= minimum)
        .unwrap_or_else(|| panic!("{name} must be an integer >= {minimum}"))
}

fn parse_turn_tls(value: &str) -> bool {
    match value.trim().to_ascii_lowercase().as_str() {
        "1" | "true" | "yes" | "on" => true,
        "0" | "false" | "no" | "off" => false,
        _ => panic!("invalid TURN_TLS"),
    }
}

fn enqueue_signal(tx: &Tx, msg: ServerMsg) -> bool {
    tx.capacity() > SIGNAL_QUEUE_RESERVE && tx.try_send(msg).is_ok()
}

impl Config {
    fn from_env() -> Self {
        let bind = env_or("BIND", "0.0.0.0:8080")
            .parse()
            .expect("invalid BIND");
        let turn_secret_path = env::var("TURN_SECRET_FILE").expect("TURN_SECRET_FILE is required");
        let turn_secret = fs::read_to_string(turn_secret_path)
            .expect("TURN_SECRET_FILE unreadable")
            .trim()
            .to_string();
        assert!(
            turn_secret.len() >= 32 && !turn_secret.starts_with("replace-"),
            "TURN_SECRET must contain at least 32 random characters"
        );
        let config = Self {
            bind,
            turn_secret,
            turn_host: env_or("TURN_HOST", "localhost"),
            turn_tls: parse_turn_tls(&env_or("TURN_TLS", "0")),
            turn_ttl_secs: limit("TURN_TTL_SECS", 600, 30),
            max_rooms: limit("MAX_ROOMS", 20, 1),
            max_failures: limit("MAX_FAILURES", 5, 1),
            failure_window_secs: limit("FAILURE_WINDOW_SECS", 86400, 1),
            ban_secs: limit("BAN_SECS", 86400, 1),
            max_ip_states: limit("MAX_IP_STATES", 10000, 1),
            max_connections: limit("MAX_CONNECTIONS", 256, 1),
            max_connections_per_ip: limit("MAX_CONNECTIONS_PER_IP", 4, 1),
            reserved_connections: limit("RESERVED_CONNECTIONS", 40, 0),
            auth_timeout_secs: limit("AUTH_TIMEOUT_SECS", 3, 1),
            trusted_proxy: env::var("TRUSTED_PROXY_IP")
                .ok()
                .map(|ip| ip.parse().expect("invalid TRUSTED_PROXY_IP")),
            max_creates_per_minute: limit("MAX_CREATES_PER_MINUTE", 10, 1),
            max_joins_per_minute: limit("MAX_JOINS_PER_MINUTE", 30, 1),
            max_global_creates_per_minute: limit("MAX_GLOBAL_CREATES_PER_MINUTE", 20, 1),
        };
        config.validate();
        config
    }

    fn validate(&self) {
        assert!(
            self.reserved_connections < self.max_connections,
            "RESERVED_CONNECTIONS must be less than MAX_CONNECTIONS"
        );
    }
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt::init();
    let cfg = Arc::new(Config::from_env());
    let metrics = Arc::new(Metrics::default());
    let app = App {
        reports: Arc::new(Reports::new(env::var("DIAGNOSTIC_AUTH_FILE").ok().map(
            |path| fs::read_to_string(path).expect("DIAGNOSTIC_AUTH_FILE unreadable"),
        ))),
        cfg: cfg.clone(),
        core: Arc::new(Mutex::new(Core {
            rooms: HashMap::new(),
            devices: HashMap::new(),
            direct: HashMap::new(),
            ips: HashMap::new(),
            global_creates: VecDeque::new(),
            metrics: metrics.clone(),
        })),
        next_id: Arc::new(AtomicU64::new(1)),
        metrics,
        connections: Arc::new(ConnectionLimiter::new(&cfg)),
    };

    spawn_ip_cleanup(app.clone());
    spawn_turn_refresh(app.clone());

    let router = Router::new()
        .route("/healthz", get(|| async { "ok" }))
        .route("/metrics", get(metrics_handler))
        .route("/ws", get(ws_handler))
        .with_state(app);

    let listener = tokio::net::TcpListener::bind(cfg.bind)
        .await
        .expect("bind failed");
    info!("listening on {}", cfg.bind);
    axum::serve(
        listener,
        router.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await
    .expect("server failed");
}

struct Delivery {
    payload: Bytes,
    confirmed: oneshot::Sender<bool>,
}

#[derive(Clone)]
struct Inbox {
    key: String,
    tx: mpsc::Sender<Delivery>,
}

#[derive(Default)]
struct ReportLimit(VecDeque<(IpAddr, Instant)>);

impl ReportLimit {
    fn allow(&mut self, ip: IpAddr, per_ip: usize, total: usize) -> bool {
        let now = Instant::now();
        self.0
            .retain(|(_, time)| now.duration_since(*time) < RATE_WINDOW);
        if self.0.len() >= total || self.0.iter().filter(|(addr, _)| *addr == ip).count() >= per_ip
        {
            return false;
        }
        self.0.push_back((ip, now));
        true
    }
}

struct Reports {
    auth: Option<(String, [u8; 32])>,
    inbox: watch::Sender<Option<Inbox>>,
    watchers: Semaphore,
    logins: Mutex<ReportLimit>,
    sends: Mutex<ReportLimit>,
}

async fn reply(socket: &mut WebSocket, text: &str) -> bool {
    matches!(
        timeout(
            Duration::from_secs(3),
            socket.send(Message::Text(text.into()))
        )
        .await,
        Ok(Ok(()))
    )
}

impl Reports {
    fn new(secret: Option<String>) -> Self {
        let auth = secret.map(|value| {
            let (salt, digest) = value
                .trim()
                .split_once(':')
                .expect("invalid diagnostic auth");
            let mut key = [0; 32];
            hex::decode_to_slice(digest, &mut key).expect("invalid diagnostic verifier");
            assert!(
                salt.len() == 32 && hex::decode(salt).is_ok(),
                "invalid diagnostic salt"
            );
            (salt.to_owned(), key)
        });
        Self {
            auth,
            inbox: watch::channel(None).0,
            watchers: Semaphore::new(24),
            logins: Mutex::default(),
            sends: Mutex::default(),
        }
    }

    async fn login(
        &self,
        mut socket: WebSocket,
        ip: IpAddr,
        guard: &mut ConnectionGuard,
        key: String,
    ) {
        let Some((salt, verifier)) = &self.auth else {
            return;
        };
        if key.len() != 88
            || !STANDARD
                .decode(&key)
                .is_ok_and(|raw| raw.len() == 65 && raw[0] == 4)
        {
            return;
        }
        if !self.logins.lock().await.allow(ip, 5, 40) {
            reply(&mut socket, "limited").await;
            return;
        }
        let nonce = hex::encode(rand::random::<[u8; 32]>());
        if !reply(&mut socket, &format!("challenge:{salt}:{nonce}")).await {
            return;
        }
        let Ok(Some(Ok(Message::Text(proof)))) =
            timeout(Duration::from_secs(10), socket.recv()).await
        else {
            return;
        };
        let mut mac = Hmac::<Sha256>::new_from_slice(verifier).expect("HMAC");
        mac.update(format!("diagnostic-v1|{nonce}|{key}").as_bytes());
        if !STANDARD
            .decode(proof.as_bytes())
            .is_ok_and(|bytes| mac.verify_slice(&bytes).is_ok())
        {
            reply(&mut socket, "denied").await;
            return;
        }
        let (tx, mut rx) = mpsc::channel(4);
        if !self.inbox.send_if_modified(|slot| {
            if slot.is_some() {
                return false;
            }
            *slot = Some(Inbox { key, tx });
            true
        }) {
            reply(&mut socket, "busy").await;
            return;
        }
        guard.authenticate();
        if reply(&mut socket, "ready").await {
            loop {
                tokio::select! {
                    Some(delivery) = rx.recv() => {
                        if delivery.confirmed.is_closed() { continue; }
                        if !matches!(timeout(Duration::from_secs(3), socket.send(Message::Binary(delivery.payload))).await, Ok(Ok(()))) { break; }
                        let Ok(Some(Ok(Message::Text(ack)))) = timeout(Duration::from_secs(6), socket.recv()).await else { break };
                        let _ = delivery.confirmed.send(ack == "received");
                        if ack != "received" && ack != "invalid" { break; }
                    }
                    _ = socket.recv() => break,
                    _ = tokio::time::sleep(Duration::from_secs(10)) => {
                        if !reply(&mut socket, "ping").await { break; }
                        if !matches!(timeout(Duration::from_secs(6), socket.recv()).await, Ok(Some(Ok(Message::Text(value)))) if value == "pong") { break; }
                    }
                }
            }
        }
        self.inbox.send_replace(None);
    }

    async fn watch(&self, mut socket: WebSocket, ip: IpAddr, guard: &mut ConnectionGuard) {
        if self.auth.is_none() {
            return;
        }
        let Ok(_permit) = self.watchers.try_acquire() else {
            return;
        };
        guard.authenticate();
        let mut state = self.inbox.subscribe();
        let mut heartbeat = tokio::time::interval(Duration::from_secs(12));
        heartbeat.tick().await;
        let mut awaiting_pong = false;
        loop {
            let inbox = state.borrow_and_update().clone();
            let key = inbox
                .as_ref()
                .map_or("offline", |receiver| receiver.key.as_str());
            if !reply(&mut socket, key).await {
                break;
            }
            tokio::select! {
                _ = state.changed() => continue,
                message = socket.recv() => {
                    if awaiting_pong && matches!(message, Some(Ok(Message::Pong(_)))) {
                        awaiting_pong = false;
                        continue;
                    }
                    let (Some(receiver), Some(Ok(Message::Binary(payload)))) = (inbox, message) else { break };
                    if payload.len() < 93 || payload[0] != 4 || !self.sends.lock().await.allow(ip, 10, 60) {
                        reply(&mut socket, "limited").await;
                        break;
                    }
                    let (confirmed, ack) = oneshot::channel();
                    let sent = receiver.tx.try_send(Delivery { payload, confirmed }).is_ok()
                        && matches!(timeout(Duration::from_secs(12), ack).await, Ok(Ok(true)));
                    reply(&mut socket, if sent { "received" } else { "unconfirmed" }).await;
                    break;
                }
                _ = heartbeat.tick() => {
                    if awaiting_pong || !matches!(timeout(Duration::from_secs(3), socket.send(Message::Ping(Bytes::new()))).await, Ok(Ok(()))) { break; }
                    awaiting_pong = true;
                }
            }
        }
    }
}

struct ConnectionState {
    total: usize,
    pending_auth: usize,
    per_ip: HashMap<IpAddr, usize>,
}

struct ConnectionLimiter {
    state: std::sync::Mutex<ConnectionState>,
    max_total: usize,
    max_pending: usize,
    max_per_ip: usize,
}

impl ConnectionLimiter {
    fn new(cfg: &Config) -> Self {
        Self {
            state: std::sync::Mutex::new(ConnectionState {
                total: 0,
                pending_auth: 0,
                per_ip: HashMap::new(),
            }),
            max_total: cfg.max_connections,
            max_pending: cfg.max_connections - cfg.reserved_connections,
            max_per_ip: cfg.max_connections_per_ip,
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, ConnectionState> {
        self.state.lock().unwrap_or_else(|error| error.into_inner())
    }
}

struct ConnectionGuard {
    limiter: Arc<ConnectionLimiter>,
    metrics: Arc<Metrics>,
    ip: IpAddr,
    pending_auth: bool,
}

impl ConnectionGuard {
    fn acquire(app: &App, ip: IpAddr) -> Option<Self> {
        let mut state = app.connections.lock();
        if state.total >= app.connections.max_total
            || state.pending_auth >= app.connections.max_pending
            || state.per_ip.get(&ip).copied().unwrap_or(0) >= app.connections.max_per_ip
        {
            app.metrics
                .connections_rejected
                .fetch_add(1, Ordering::Relaxed);
            return None;
        }
        state.total += 1;
        state.pending_auth += 1;
        *state.per_ip.entry(ip).or_default() += 1;
        app.metrics
            .active_connections
            .store(state.total as u64, Ordering::Relaxed);
        app.metrics
            .pending_auth_connections
            .store(state.pending_auth as u64, Ordering::Relaxed);
        Some(Self {
            limiter: app.connections.clone(),
            metrics: app.metrics.clone(),
            ip,
            pending_auth: true,
        })
    }

    fn authenticate(&mut self) {
        if !self.pending_auth {
            return;
        }
        let mut state = self.limiter.lock();
        state.pending_auth = state.pending_auth.saturating_sub(1);
        self.pending_auth = false;
        self.metrics
            .pending_auth_connections
            .store(state.pending_auth as u64, Ordering::Relaxed);
    }
}

impl Drop for ConnectionGuard {
    fn drop(&mut self) {
        let mut state = self.limiter.lock();
        state.total = state.total.saturating_sub(1);
        if self.pending_auth {
            state.pending_auth = state.pending_auth.saturating_sub(1);
        }
        if let Some(count) = state.per_ip.get_mut(&self.ip) {
            *count -= 1;
            if *count == 0 {
                state.per_ip.remove(&self.ip);
            }
        }
        self.metrics
            .active_connections
            .store(state.total as u64, Ordering::Relaxed);
        self.metrics
            .pending_auth_connections
            .store(state.pending_auth as u64, Ordering::Relaxed);
    }
}

async fn metrics_handler(State(app): State<App>) -> impl IntoResponse {
    let core = app.core.lock().await;
    let body = app.metrics.render(core.rooms.len(), core.ips.len());
    (
        [(
            header::CONTENT_TYPE,
            "text/plain; version=0.0.4; charset=utf-8",
        )],
        body,
    )
}

fn spawn_ip_cleanup(app: App) {
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(Duration::from_secs(60));
        loop {
            ticker.tick().await;
            let mut core = app.core.lock().await;
            let now = Instant::now();
            let cfg = &app.cfg;
            let mut ips = std::mem::take(&mut core.ips);
            let rooms = &core.rooms;
            ips.retain(|_, state| {
                state.prune(now, cfg);
                state.is_banned(now)
                    || state
                        .hosted_room
                        .as_ref()
                        .is_some_and(|room| rooms.contains_key(room))
                    || !state.failures.is_empty()
                    || !state.creates.is_empty()
                    || !state.joins.is_empty()
            });
            core.ips = ips;
            prune_queue(&mut core.global_creates, now, RATE_WINDOW);
        }
    });
}

fn turn_refresh_margin(ttl_secs: u64) -> u64 {
    (ttl_secs / 3).clamp(1, 120)
}

fn turn_refresh_interval(ttl_secs: u64) -> Duration {
    Duration::from_secs((ttl_secs / 4).clamp(1, 15))
}

fn spawn_turn_refresh(app: App) {
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(turn_refresh_interval(app.cfg.turn_ttl_secs));
        loop {
            ticker.tick().await;
            let mut core = app.core.lock().await;
            core.refresh_turn_credentials(&app.cfg, unix_seconds());
        }
    });
}

async fn ws_handler(
    ws: WebSocketUpgrade,
    State(app): State<App>,
    headers: HeaderMap,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
) -> impl IntoResponse {
    let via_trusted_proxy = app
        .cfg
        .trusted_proxy
        .is_some_and(|proxy| same_socket_ip(peer.ip(), proxy));
    if !same_origin(&headers, via_trusted_proxy) {
        app.metrics.origin_rejected.fetch_add(1, Ordering::Relaxed);
        return (StatusCode::FORBIDDEN, "origin rejected").into_response();
    }
    let ip = client_ip(&headers, peer, app.cfg.trusted_proxy);
    let Some(mut guard) = ConnectionGuard::acquire(&app, ip) else {
        return (StatusCode::SERVICE_UNAVAILABLE, "busy").into_response();
    };
    ws.max_message_size(32 * 1024)
        .max_frame_size(32 * 1024)
        .on_upgrade(move |socket| async move {
            handle(socket, app, ip, &mut guard).await;
        })
}

fn same_origin(headers: &HeaderMap, via_trusted_proxy: bool) -> bool {
    let host = headers
        .get(header::HOST)
        .and_then(|value| value.to_str().ok());
    let origin = headers
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok());
    let proto = if via_trusted_proxy {
        headers
            .get("x-forwarded-proto")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.split(',').next())
            .map(str::trim)
            .unwrap_or("http")
    } else {
        "http"
    };
    matches!(
        (host, origin),
        (Some(host), Some(origin)) if origin == format!("{proto}://{host}")
    )
}

fn normalize_ip(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V4(ip) => IpAddr::V4(ip),
        IpAddr::V6(ip) => {
            if let Some(ip) = ip.to_ipv4_mapped() {
                IpAddr::V4(ip)
            } else {
                let bits = u128::from(ip) & (u128::from(u64::MAX) << 64);
                IpAddr::V6(Ipv6Addr::from(bits))
            }
        }
    }
}

fn client_ip(headers: &HeaderMap, peer: SocketAddr, trusted_proxy: Option<IpAddr>) -> IpAddr {
    let forwarded = trusted_proxy
        .is_some_and(|proxy| same_socket_ip(peer.ip(), proxy))
        .then(|| {
            headers
                .get("x-forwarded-for")
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.split(',').next())
                .and_then(|s| s.trim().parse().ok())
        })
        .flatten();
    let ip = forwarded.unwrap_or(peer.ip());
    normalize_ip(ip)
}

fn same_socket_ip(first: IpAddr, second: IpAddr) -> bool {
    unmap_ip(first) == unmap_ip(second)
}

fn unmap_ip(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(v6) => v6
            .to_ipv4_mapped()
            .map(IpAddr::V4)
            .unwrap_or(IpAddr::V6(v6)),
        ip => ip,
    }
}

async fn handle(mut socket: WebSocket, app: App, ip: IpAddr, guard: &mut ConnectionGuard) {
    let Ok(Some(Ok(Message::Text(first)))) = timeout(
        Duration::from_secs(app.cfg.auth_timeout_secs),
        socket.recv(),
    )
    .await
    else {
        return;
    };
    let Ok(msg) = serde_json::from_str::<ClientMsg>(first.as_str()) else {
        app.metrics.invalid_messages.fetch_add(1, Ordering::Relaxed);
        let _ = send(
            &mut socket,
            &ServerMsg::Error {
                message: "invalid message".into(),
            },
        )
        .await;
        return;
    };
    let id = app.next_id.fetch_add(1, Ordering::Relaxed);
    if let ClientMsg::DiagnosticLogin { key } = msg {
        return app.reports.login(socket, ip, guard, key).await;
    }
    if matches!(msg, ClientMsg::DiagnosticWatch) {
        return app.reports.watch(socket, ip, guard).await;
    }
    if matches!(msg, ClientMsg::Hello) {
        return phone(socket, app, ip, guard, id).await;
    }
    let (tx, rx) = mpsc::channel(PEER_QUEUE_CAPACITY);
    let result = {
        let mut core = app.core.lock().await;
        let now = Instant::now();
        match msg {
            ClientMsg::Create { h } if is_hex_64(&h) => core
                .create_room(&app.cfg, ip, id, tx, &h.to_ascii_lowercase(), now)
                .map(|room| (room, None)),
            ClientMsg::Join { room, h } => core
                .join_room(&app.cfg, ip, Peer { id, tx }, &room, &h, now)
                .map(|ice_servers| (room, Some(ice_servers)))
                .map_err(|error| match error {
                    JoinError::Banned | JoinError::BadCredentials { banned: true } => {
                        ServerMsg::Banned
                    }
                    JoinError::Dissolved | JoinError::BadCredentials { banned: false } => {
                        ServerMsg::Dissolved
                    }
                    JoinError::RoomFull => ServerMsg::RoomFull,
                    JoinError::RateLimited => ServerMsg::RateLimited,
                }),
            _ => Err(ServerMsg::Error {
                message: "invalid create or join".into(),
            }),
        }
    };
    let (room, guest_ice) = match result {
        Ok(joined) => joined,
        Err(error) => {
            let _ = send(&mut socket, &error).await;
            return;
        }
    };
    guard.authenticate();
    let host = guest_ice.is_none();
    let reply = match guest_ice {
        Some(ice_servers) => ServerMsg::Joined {
            room: room.clone(),
            ice_servers,
        },
        None => ServerMsg::Created { room: room.clone() },
    };
    if send(&mut socket, &reply).await.is_ok() {
        let (sink, mut stream) = socket.split();
        let receive = async {
            let mut budget = MessageBudget::new();
            while let Some(msg) = next_client_message(&mut stream, &app.metrics, &mut budget).await
            {
                match msg {
                    ClientMsg::Signal { data } => app.core.lock().await.relay(&room, id, data),
                    ClientMsg::Mute { muted } => app.core.lock().await.relay_mute(&room, id, muted),
                    ClientMsg::End => break,
                    _ => {}
                }
            }
        };
        tokio::select! {
            _ = sender_loop(sink, rx) => {},
            _ = receive => {},
        }
    }
    let mut core = app.core.lock().await;
    if host {
        core.host_left(&room, id);
    } else {
        core.guest_left(&room, id);
    }
}

async fn next_client_message(
    stream: &mut SplitStream<WebSocket>,
    metrics: &Metrics,
    budget: &mut MessageBudget,
) -> Option<ClientMsg> {
    loop {
        let Ok(next) = timeout(Duration::from_secs(35), stream.next()).await else {
            return None;
        };
        let msg = match next {
            Some(Ok(Message::Close(_))) | Some(Err(_)) | None => return None,
            Some(Ok(msg)) => msg,
        };
        if !budget.allow(Instant::now()) {
            metrics.rate_limited.fetch_add(1, Ordering::Relaxed);
            return None;
        }
        match msg {
            Message::Text(text) => match serde_json::from_str(text.as_str()) {
                Ok(msg) => return Some(msg),
                Err(_) => {
                    metrics.invalid_messages.fetch_add(1, Ordering::Relaxed);
                }
            },
            Message::Binary(_) => {
                metrics.invalid_messages.fetch_add(1, Ordering::Relaxed);
                return None;
            }
            _ => {}
        }
    }
}

const MAX_CLIENT_MESSAGES: u16 = 120;

struct MessageBudget {
    window: Instant,
    count: u16,
}

impl MessageBudget {
    fn new() -> Self {
        Self {
            window: Instant::now(),
            count: 0,
        }
    }

    fn allow(&mut self, now: Instant) -> bool {
        if now.saturating_duration_since(self.window) >= Duration::from_secs(10) {
            self.window = now;
            self.count = 0;
        }
        self.count = self.count.saturating_add(1);
        self.count <= MAX_CLIENT_MESSAGES
    }
}

async fn sender_loop(mut sink: SplitSink<WebSocket, Message>, mut rx: mpsc::Receiver<ServerMsg>) {
    let mut ping = tokio::time::interval(Duration::from_secs(10));
    ping.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        tokio::select! {
            msg = rx.recv() => {
                let Some(msg) = msg else {
                    break;
                };
                let Ok(text) = serde_json::to_string(&msg) else {
                    continue;
                };
                if sink.send(Message::Text(text.into())).await.is_err() {
                    break;
                }
            }
            _ = ping.tick() => {
                if sink.send(Message::Ping(Bytes::new())).await.is_err() {
                    break;
                }
            }
        }
    }
}

async fn send(socket: &mut WebSocket, msg: &ServerMsg) -> Result<(), axum::Error> {
    let Ok(text) = serde_json::to_string(msg) else {
        return Ok(());
    };
    socket.send(Message::Text(text.into())).await
}

struct Device {
    peer: Peer,
    key: String,
    call: Option<String>,
    last_ring: Option<Instant>,
}

struct Direct {
    caller: String,
    callee: String,
    deadline: Instant,
    timeout: Option<tokio::task::AbortHandle>,
}

fn device_number(key: &str, signature: &str, challenge: &str) -> Option<String> {
    use std::ffi::{c_int, c_long, c_void};
    use std::ptr::null_mut;
    #[cfg_attr(
        target_os = "linux",
        link(name = "libcrypto.so.3", kind = "dylib", modifiers = "+verbatim")
    )]
    #[cfg_attr(not(target_os = "linux"), link(name = "crypto"))]
    unsafe extern "C" {
        fn d2i_PUBKEY(out: *mut *mut c_void, data: *mut *const u8, len: c_long) -> *mut c_void;
        fn EVP_PKEY_free(key: *mut c_void);
        fn EVP_MD_CTX_new() -> *mut c_void;
        fn EVP_MD_CTX_free(ctx: *mut c_void);
        fn EVP_sha256() -> *const c_void;
        fn EVP_DigestVerifyInit(
            ctx: *mut c_void,
            out: *mut *mut c_void,
            md: *const c_void,
            engine: *mut c_void,
            key: *mut c_void,
        ) -> c_int;
        fn EVP_DigestVerify(
            ctx: *mut c_void,
            sig: *const u8,
            len: usize,
            msg: *const u8,
            size: usize,
        ) -> c_int;
    }
    let bytes = STANDARD.decode(key).ok()?;
    let sig = STANDARD.decode(signature).ok()?;
    if bytes.len() != 91
        || sig.len() > 72
        || hex::encode(&bytes[..27]) != "3059301306072a8648ce3d020106082a8648ce3d03010703420004"
    {
        return None;
    }
    let valid = unsafe {
        let public = d2i_PUBKEY(null_mut(), &mut bytes.as_ptr(), bytes.len() as c_long);
        let ctx = EVP_MD_CTX_new();
        let ok = !public.is_null()
            && !ctx.is_null()
            && EVP_DigestVerifyInit(ctx, null_mut(), EVP_sha256(), null_mut(), public) == 1
            && EVP_DigestVerify(
                ctx,
                sig.as_ptr(),
                sig.len(),
                challenge.as_ptr(),
                challenge.len(),
            ) == 1;
        EVP_MD_CTX_free(ctx);
        EVP_PKEY_free(public);
        ok
    };
    if !valid {
        return None;
    }
    let mut prefix = [0u8; 16];
    prefix[6..].copy_from_slice(&Sha256::digest(bytes)[..10]);
    let bits = u128::from_be_bytes(prefix);
    Some(
        (0..16)
            .rev()
            .map(|pos| ROOM_ALPHABET[((bits >> (pos * 5)) & 31) as usize] as char)
            .collect(),
    )
}

async fn phone(mut socket: WebSocket, app: App, ip: IpAddr, guard: &mut ConnectionGuard, id: u64) {
    let nonce = hex::encode(rand::random::<[u8; 32]>());
    let challenge = format!("mimiim-login-v1:{nonce}");
    if send(&mut socket, &ServerMsg::Challenge { nonce })
        .await
        .is_err()
    {
        return;
    }
    let Ok(Some(Ok(Message::Text(text)))) = timeout(
        Duration::from_secs(app.cfg.auth_timeout_secs),
        socket.recv(),
    )
    .await
    else {
        return;
    };
    let Ok(ClientMsg::Login { key, signature }) = serde_json::from_str(&text) else {
        return;
    };
    let Some(number) = device_number(&key, &signature, &challenge) else {
        return;
    };
    let (tx, rx) = mpsc::channel(PEER_QUEUE_CAPACITY);
    {
        let mut core = app.core.lock().await;
        if core.devices.contains_key(&number) {
            drop(core);
            let _ = send(
                &mut socket,
                &ServerMsg::Unavailable {
                    reason: "duplicate",
                },
            )
            .await;
            return;
        }
        let _ = tx.try_send(ServerMsg::Online);
        core.devices.insert(
            number.clone(),
            Device {
                key,
                peer: Peer { id, tx },
                call: None,
                last_ring: None,
            },
        );
    }
    guard.authenticate();
    let (sink, mut stream) = socket.split();
    let receive = async {
        let mut budget = MessageBudget::new();
        while let Some(msg) = next_client_message(&mut stream, &app.metrics, &mut budget).await {
            let mut core = app.core.lock().await;
            let active = core.devices[&number].call.clone();
            match (msg, active) {
                (ClientMsg::Dial { to }, None) => {
                    match core.dial(&app.cfg, ip, &number, to, Instant::now()) {
                        Ok(call) => {
                            let state = app.core.clone();
                            let pair = core.direct.get_mut(&call).unwrap();
                            let deadline = pair.deadline;
                            let timer = tokio::spawn(async move {
                                tokio::time::sleep_until(deadline.into()).await;
                                let mut core = state.lock().await;
                                if core
                                    .rooms
                                    .get(&call)
                                    .is_some_and(|room| room.guest.is_none())
                                {
                                    core.hangup(&call, "timeout");
                                }
                            });
                            pair.timeout = Some(timer.abort_handle());
                        }
                        Err(reason) => {
                            let _ = core.devices[&number]
                                .peer
                                .tx
                                .try_send(ServerMsg::Unavailable { reason });
                        }
                    }
                }
                (ClientMsg::Accept { call }, Some(active)) if call == active => {
                    core.answer(&app.cfg, &call, &number)
                }
                (ClientMsg::Hangup { call }, Some(active)) if call == active => {
                    let reason = if core.rooms[&call].guest.is_some() {
                        "ended"
                    } else if core.direct[&call].callee == number {
                        "rejected"
                    } else {
                        "cancelled"
                    };
                    core.hangup(&call, reason);
                }
                (ClientMsg::Forward { call, data }, Some(active))
                    if call == active && core.rooms[&call].guest.is_some() =>
                {
                    core.relay(&call, id, data)
                }
                (ClientMsg::Mic { call, muted }, Some(active)) if call == active => {
                    core.relay_mute(&call, id, muted)
                }
                _ => {}
            }
        }
    };
    tokio::select! {
        _ = sender_loop(sink, rx) => {},
        _ = receive => {},
    }
    let mut core = app.core.lock().await;
    if let Some(call) = core.devices.remove(&number).and_then(|device| device.call) {
        core.hangup(&call, "disconnected");
    }
}

impl Core {
    fn dial(
        &mut self,
        cfg: &Config,
        ip: IpAddr,
        from: &str,
        to: String,
        now: Instant,
    ) -> Result<String, &'static str> {
        if from == to || to.len() != 16 || !to.bytes().all(|byte| ROOM_ALPHABET.contains(&byte)) {
            return Err("offline");
        }
        if !self.ips.contains_key(&ip) && self.ips.len() >= cfg.max_ip_states {
            return Err("limited");
        }
        let state = self.ips.entry(ip).or_default();
        state.prune(now, cfg);
        if state.is_banned(now)
            || !take_rate_slot(&mut state.creates, now, cfg.max_creates_per_minute)
        {
            return Err("limited");
        }
        let caller = &self.devices[from];
        let callee = self.devices.get(&to).ok_or("offline")?;
        if state.hosted_room.is_some()
            || caller.call.is_some()
            || callee.call.is_some()
            || self.rooms.len() >= cfg.max_rooms
        {
            return Err("busy");
        }
        if callee
            .last_ring
            .is_some_and(|last| now.duration_since(last) < Duration::from_secs(3))
            || !take_rate_slot(
                &mut self.global_creates,
                now,
                cfg.max_global_creates_per_minute,
            )
        {
            return Err("limited");
        }
        let call = hex::encode(rand::random::<[u8; 16]>());
        let outgoing = caller.peer.tx.try_reserve().map_err(|_| "busy")?;
        let incoming = callee.peer.tx.try_reserve().map_err(|_| "busy")?;
        outgoing.send(ServerMsg::Ringing {
            call: call.clone(),
            key: callee.key.clone(),
            incoming: false,
        });
        incoming.send(ServerMsg::Ringing {
            call: call.clone(),
            key: caller.key.clone(),
            incoming: true,
        });
        self.rooms.insert(
            call.clone(),
            Room {
                host_id: caller.peer.id,
                host_ip: ip,
                host_tx: caller.peer.tx.clone(),
                guest: None,
                turn_expires: 0,
                verifier: String::new(),
            },
        );
        state.hosted_room = Some(call.clone());
        self.devices.get_mut(from).unwrap().call = Some(call.clone());
        let target = self.devices.get_mut(&to).unwrap();
        target.call = Some(call.clone());
        target.last_ring = Some(now);
        self.direct.insert(
            call.clone(),
            Direct {
                caller: from.to_owned(),
                callee: to,
                deadline: now + Duration::from_secs(30),
                timeout: None,
            },
        );
        self.metrics.rooms_created.fetch_add(1, Ordering::Relaxed);
        Ok(call)
    }

    fn answer(&mut self, cfg: &Config, call: &str, number: &str) {
        let Some(direct) = self.direct.get_mut(call) else {
            return;
        };
        if direct.callee != number || self.rooms[call].guest.is_some() {
            return;
        }
        if Instant::now() >= direct.deadline {
            return self.hangup(call, "timeout");
        }
        if let Some(timer) = direct.timeout.take() {
            timer.abort();
        }
        let guest = &self.devices[number].peer;
        let room = self.rooms.get_mut(call).unwrap();
        let expiry = unix_seconds() + cfg.turn_ttl_secs;
        room.guest = Some(Peer {
            id: guest.id,
            tx: guest.tx.clone(),
        });
        room.turn_expires = expiry;
        self.metrics.joins.fetch_add(1, Ordering::Relaxed);
        for (tx, role) in [(room.host_tx.clone(), "host"), (guest.tx.clone(), "guest")] {
            if tx
                .try_send(ServerMsg::Answered {
                    call: call.to_owned(),
                    ice_servers: ice_servers(cfg, call, role, expiry),
                })
                .is_err()
            {
                return self.hangup(call, "disconnected");
            }
        }
    }

    fn hangup(&mut self, call: &str, reason: &'static str) {
        let Some(pair) = self.direct.remove(call) else {
            return;
        };
        if let Some(timer) = pair.timeout {
            timer.abort();
        }
        if let Some(room) = self.rooms.remove(call) {
            if let Some(state) = self.ips.get_mut(&room.host_ip) {
                if state.hosted_room.as_deref() == Some(call) {
                    state.hosted_room = None;
                }
            }
        }
        self.metrics.rooms_dissolved.fetch_add(1, Ordering::Relaxed);
        for number in [pair.caller, pair.callee] {
            if let Some(device) = self.devices.get_mut(&number) {
                device.call = None;
                let _ = device.peer.tx.try_send(ServerMsg::Ended {
                    call: call.to_owned(),
                    reason,
                });
            }
        }
    }

    fn create_room(
        &mut self,
        cfg: &Config,
        ip: IpAddr,
        host_id: u64,
        host_tx: Tx,
        h: &str,
        now: Instant,
    ) -> Result<String, ServerMsg> {
        if !self.ips.contains_key(&ip) && self.ips.len() >= cfg.max_ip_states {
            self.metrics.rate_limited.fetch_add(1, Ordering::Relaxed);
            return Err(ServerMsg::RateLimited);
        }
        let old_room = {
            let state = self.ips.entry(ip).or_default();
            state.prune(now, cfg);
            if state.is_banned(now) {
                self.metrics
                    .banned_rejections
                    .fetch_add(1, Ordering::Relaxed);
                return Err(ServerMsg::Banned);
            }
            if state.creates.len() >= cfg.max_creates_per_minute {
                self.metrics.rate_limited.fetch_add(1, Ordering::Relaxed);
                return Err(ServerMsg::RateLimited);
            }
            state.hosted_room.clone()
        };

        let replacing = old_room
            .as_ref()
            .is_some_and(|room| self.rooms.contains_key(room));
        if self.rooms.len() >= cfg.max_rooms && !replacing {
            self.metrics
                .server_full_rejections
                .fetch_add(1, Ordering::Relaxed);
            return Err(ServerMsg::ServerFull);
        }
        prune_queue(&mut self.global_creates, now, RATE_WINDOW);
        if self.global_creates.len() >= cfg.max_global_creates_per_minute {
            self.metrics.rate_limited.fetch_add(1, Ordering::Relaxed);
            return Err(ServerMsg::RateLimited);
        }

        let mut rng = rand::rng();
        let room_id = loop {
            let candidate: String = (0..8)
                .map(|_| ROOM_ALPHABET[rng.random_range(0..ROOM_ALPHABET.len())] as char)
                .collect();
            if !self.rooms.contains_key(&candidate) {
                break candidate;
            }
        };
        if let Some(old) = old_room {
            if self.direct.contains_key(&old) {
                return Err(ServerMsg::RoomFull);
            }
            if self.rooms.contains_key(&old) {
                self.dissolve_room(&old);
            } else if let Some(state) = self.ips.get_mut(&ip) {
                state.hosted_room = None;
            }
        }
        let state = self.ips.get_mut(&ip).expect("ip state");
        state.creates.push_back(now);
        self.global_creates.push_back(now);
        let verifier = verifier(h);
        self.rooms.insert(
            room_id.clone(),
            Room {
                host_id,
                host_ip: ip,
                host_tx,
                guest: None,
                turn_expires: 0,
                verifier,
            },
        );
        if let Some(state) = self.ips.get_mut(&ip) {
            state.hosted_room = Some(room_id.clone());
        }
        self.metrics.rooms_created.fetch_add(1, Ordering::Relaxed);
        Ok(room_id)
    }

    fn join_room(
        &mut self,
        cfg: &Config,
        ip: IpAddr,
        guest: Peer,
        room_id: &str,
        h: &str,
        now: Instant,
    ) -> Result<Vec<IceServer>, JoinError> {
        if !self.ips.contains_key(&ip) && self.ips.len() >= cfg.max_ip_states {
            self.metrics.rate_limited.fetch_add(1, Ordering::Relaxed);
            return Err(JoinError::RateLimited);
        }
        {
            let state = self.ips.entry(ip).or_default();
            state.prune(now, cfg);
            if state.is_banned(now) {
                self.metrics
                    .banned_rejections
                    .fetch_add(1, Ordering::Relaxed);
                return Err(JoinError::Banned);
            }
            if !take_rate_slot(&mut state.joins, now, cfg.max_joins_per_minute) {
                self.metrics.rate_limited.fetch_add(1, Ordering::Relaxed);
                return Err(JoinError::RateLimited);
            }
        }

        if self.direct.contains_key(room_id) {
            return Err(JoinError::Dissolved);
        }
        let Some(room) = self.rooms.get_mut(room_id) else {
            return Err(JoinError::Dissolved);
        };
        let candidate = if is_hex_64(h) {
            verifier(&h.to_ascii_lowercase())
        } else {
            String::new()
        };
        if !ct_eq(&candidate, &room.verifier) {
            self.metrics.auth_failures.fetch_add(1, Ordering::Relaxed);
            let state = self.ips.entry(ip).or_default();
            state.prune(now, cfg);
            let banned = state.record_failure(now, cfg);
            if banned {
                self.metrics.bans.fetch_add(1, Ordering::Relaxed);
            }
            return Err(JoinError::BadCredentials { banned });
        }

        if room.guest.is_some() {
            self.metrics
                .room_full_rejections
                .fetch_add(1, Ordering::Relaxed);
            return Err(JoinError::RoomFull);
        }
        let slot = room.host_tx.try_reserve().map_err(|error| match error {
            mpsc::error::TrySendError::Closed(_) => JoinError::Dissolved,
            mpsc::error::TrySendError::Full(_) => JoinError::RateLimited,
        })?;
        let now_secs = unix_seconds();
        if room.turn_expires <= now_secs.saturating_add(turn_refresh_margin(cfg.turn_ttl_secs)) {
            room.turn_expires = now_secs.saturating_add(cfg.turn_ttl_secs);
        }
        let host_ice = ice_servers(cfg, room_id, "host", room.turn_expires);
        let guest_ice = ice_servers(cfg, room_id, "guest", room.turn_expires);
        room.guest = Some(guest);
        slot.send(ServerMsg::GuestJoined {
            ice_servers: host_ice,
        });
        self.metrics.joins.fetch_add(1, Ordering::Relaxed);
        Ok(guest_ice)
    }

    fn refresh_turn_credentials(&mut self, cfg: &Config, now_secs: u64) {
        let margin = turn_refresh_margin(cfg.turn_ttl_secs);
        for (room_id, room) in &mut self.rooms {
            let Some(guest) = &room.guest else { continue };
            if room.turn_expires == 0 || room.turn_expires.saturating_sub(now_secs) > margin {
                continue;
            }
            let (Ok(host_slot), Ok(guest_slot)) =
                (room.host_tx.try_reserve(), guest.tx.try_reserve())
            else {
                continue;
            };
            let expiry = now_secs.saturating_add(cfg.turn_ttl_secs);
            host_slot.send(ServerMsg::IceRefresh {
                ice_servers: ice_servers(cfg, room_id, "host", expiry),
            });
            guest_slot.send(ServerMsg::IceRefresh {
                ice_servers: ice_servers(cfg, room_id, "guest", expiry),
            });
            room.turn_expires = expiry;
        }
    }

    fn host_left(&mut self, room_id: &str, host_id: u64) {
        if self
            .rooms
            .get(room_id)
            .is_some_and(|room| room.host_id == host_id)
        {
            self.dissolve_room(room_id);
        }
    }

    fn guest_left(&mut self, room_id: &str, guest_id: u64) {
        let Some(room) = self.rooms.get_mut(room_id) else {
            return;
        };
        if room.guest.as_ref().is_none_or(|peer| peer.id != guest_id) {
            return;
        }
        room.guest = None;
        let _ = room.host_tx.try_send(ServerMsg::GuestLeft);
    }

    fn relay(&self, room_id: &str, from: u64, data: Value) {
        let Some(room) = self.rooms.get(room_id) else {
            return;
        };
        if let Some(peer) = room.peer_tx(from) {
            let sent = enqueue_signal(peer, ServerMsg::Signal { data });
            self.metrics
                .signals_relayed
                .fetch_add(u64::from(sent), Ordering::Relaxed);
            self.metrics
                .signals_dropped
                .fetch_add(u64::from(!sent), Ordering::Relaxed);
        }
    }

    fn relay_mute(&self, room_id: &str, from: u64, muted: bool) {
        let Some(room) = self.rooms.get(room_id) else {
            return;
        };
        if let Some(peer) = room.peer_tx(from) {
            let _ = enqueue_signal(peer, ServerMsg::Mute { muted });
        }
    }

    fn dissolve_room(&mut self, room_id: &str) {
        let Some(room) = self.rooms.remove(room_id) else {
            return;
        };
        self.metrics.rooms_dissolved.fetch_add(1, Ordering::Relaxed);
        if let Some(state) = self.ips.get_mut(&room.host_ip) {
            if state.hosted_room.as_deref() == Some(room_id) {
                state.hosted_room = None;
            }
        }
        let _ = room.host_tx.try_send(ServerMsg::Dissolved);
        if let Some(guest) = room.guest {
            let _ = guest.tx.try_send(ServerMsg::Dissolved);
        }
    }
}

fn verifier(h: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"mimiim-verifier-v1|");
    hasher.update(h.as_bytes());
    hex::encode(hasher.finalize())
}

fn is_hex_64(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn ct_eq(a: &str, b: &str) -> bool {
    a.len() == b.len() && bool::from(a.as_bytes().ct_eq(b.as_bytes()))
}

fn unix_seconds() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn ice_servers(cfg: &Config, room_id: &str, role: &str, expiry: u64) -> Vec<IceServer> {
    let username = format!("{expiry}:{room_id}:{role}");
    let credential = turn_credential(&cfg.turn_secret, &username);
    let mut urls = vec![
        format!("turn:{}:3478?transport=udp", cfg.turn_host),
        format!("turn:{}:3478?transport=tcp", cfg.turn_host),
    ];
    if cfg.turn_tls {
        urls.push(format!("turns:{}:5349?transport=tcp", cfg.turn_host));
    }
    vec![
        IceServer {
            urls: vec![format!("stun:{}:3478", cfg.turn_host)],
            username: None,
            credential: None,
        },
        IceServer {
            urls,
            username: Some(username),
            credential: Some(credential),
        },
    ]
}

fn turn_credential(secret: &str, username: &str) -> String {
    let mut mac = HmacSha1::new_from_slice(secret.as_bytes()).expect("hmac key");
    mac.update(username.as_bytes());
    STANDARD.encode(mac.finalize().into_bytes())
}

#[cfg(test)]
mod tests;
