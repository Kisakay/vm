//! Public account routes (login, set-password, reset) - TODO port (src/accounts-public.ts).
use crate::ctx::Req;
use crate::error::Handled;

pub async fn public_route(_r: &Req) -> Handled {
    Ok(None)
}
