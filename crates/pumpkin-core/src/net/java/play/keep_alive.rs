#[allow(clippy::wildcard_imports)]
use super::*;

impl JavaClient {
    pub fn handle_keep_alive(&self, player: &Player, keep_alive: &SKeepAlive) {
        let mut pending = self
            .pending_keep_alives
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(pos) = pending
            .iter()
            .position(|(id, _)| *id == keep_alive.keep_alive_id)
        {
            let (_, send_time) = pending.swap_remove(pos);
            let ping = send_time.elapsed().as_millis() as u32;
            // Vanilla logic
            show_ping(player, ping);
            self.wait_for_keep_alive.store(false, Ordering::Relaxed);
        } else if keep_alive.keep_alive_id == self.keep_alive_id.load() {
            let ping = self.last_keep_alive_time.load().elapsed().as_millis() as u32;
            show_ping(player, ping);
            self.wait_for_keep_alive.store(false, Ordering::Relaxed);
        } else {
            debug!(
                "Ignored unexpected or duplicate keep alive id {} from player {}",
                keep_alive.keep_alive_id, player.gameprofile.name
            );
        }
    }
}

/// Vanilla's average of the keep-alive round trips (the first one as is, not averaged with 0),
/// shown in the tab list: the signal bars and, after the name, the number. NetMC players may
/// join directly (WebRTC) or through the proxy; the server list's ping only sees the proxy.
fn show_ping(player: &Player, ping: u32) {
    use pumpkin_util::text::{TextComponent, color::NamedColor};
    let old = player.ping.load(Ordering::Relaxed);
    let new = if old == 0 { ping } else { (old * 3 + ping) / 4 };
    player.ping.store(new, Ordering::Relaxed);
    if new == old {
        return;
    }
    let color = match new {
        0..80 => NamedColor::Green,
        80..150 => NamedColor::Yellow,
        _ => NamedColor::Red,
    };
    player.set_tab_list_latency(new as i32);
    player.set_tab_list_name(Some(
        TextComponent::text(player.gameprofile.name.clone())
            .add_child(TextComponent::text(format!(" {new} ms")).color_named(color)),
    ));
}
