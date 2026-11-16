//! WebSocket sessions - TODO port (src/ws.ts).
use crate::tickets::{ConsoleTarget, LiveTicket};
use crate::types::Hv;
use axum::extract::ws::WebSocket;

pub async fn vnc_bridge(_s: WebSocket, _t: ConsoleTarget) {}
pub async fn serial(_s: WebSocket, _name: String, _hv: Hv) {}
pub async fn stats(_s: WebSocket, _name: String, _hv: Hv) {}
pub async fn live(_s: WebSocket, _t: LiveTicket) {}
