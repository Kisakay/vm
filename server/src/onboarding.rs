//! First-run onboarding - TODO port (src/onboarding.ts).
use crate::ctx::Req;
use crate::error::Handled;

pub fn needed() -> bool {
    false
}

pub async fn route(_r: &Req) -> Handled {
    Ok(None)
}
