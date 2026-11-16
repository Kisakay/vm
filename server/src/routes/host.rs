//! `/api/host/*` routes (port of `src/routes/host.ts`).

use crate::ctx::Ctx;
use crate::error::{Handled, bad, done};
use crate::metrics;
use serde_json::json;

pub async fn handle(c: &Ctx) -> Handled {
    if c.get("/api/host/stats") {
        let mut v = crate::host::get_host_stats(&c.hv).await?;
        v["ok"] = json!(true);
        return done(&v);
    }
    // Background interface history (recorder ticks): the node panel prefills
    // its graphs instead of starting empty on every open.
    if c.get("/api/host/net-history") {
        if metrics::metrics_db().is_none() {
            return Err(bad("history disabled (empty STATS_DB_FILE)", 404));
        }
        let since = crate::tickets::now_ms() - metrics::range_span_ms(c.q("range").unwrap_or("live"));
        return done(&json!({ "ok": true, "ifaces": metrics::host_net_history(&c.hv.name, since)? }));
    }
    Ok(None)
}
