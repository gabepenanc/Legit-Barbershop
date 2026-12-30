import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

// Sends due appointment messages. Called every 5 minutes by pg_cron with the x-cron-secret header.
// - Client texts (confirmations, 24h and 2h reminders, cancellations) and barber texts go through Twilio
//   once TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_FROM are set.
// - Barber emails (new booking, cancellation) go through Resend once RESEND_API_KEY and ALERT_FROM are set,
//   e.g. ALERT_FROM = "Legit Barbershop Bookings <bookings@innerbaynetwork.com>".
// Either one works without the other.

const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

type Due = {
  id: string; kind: string; channel: string; phone: string | null; email: string | null;
  first_name: string; client_name: string; client_phone: string | null;
  starts_at: string; ends_at: string; service: string; price_cents: number; notes: string | null;
  barber: string; shop: string; shop_phone: string | null; address: string | null;
  timezone: string; site_url: string | null; manage_token: string;
};

function when(iso: string, tz: string) {
  const d = new Date(iso);
  const day = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", month: "short", day: "numeric" }).format(d);
  const time = new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric", minute: "2-digit" }).format(d);
  return { day, time };
}

const prettyPhone = (p: string | null) => {
  const d = (p ?? "").replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");
  return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : (p ?? "");
};
const money = (c: number) => "$" + (c / 100).toFixed(c % 100 ? 2 : 0);

function message(n: Due) {
  const { day, time } = when(n.starts_at, n.timezone);
  const manage = n.site_url ? ` Change or cancel: ${n.site_url.replace(/\/$/, "")}/manage.html?t=${n.manage_token}` : (n.shop_phone ? ` To change it, call or text ${n.shop_phone}.` : "");
  const where = n.address ? ` ${n.address}.` : "";
  switch (n.kind) {
    case "confirm":
      return `${n.shop}: You're booked, ${n.first_name}! ${n.service} with ${n.barber} on ${day} at ${time}.${manage} Reply STOP to opt out.`;
    case "remind_24h":
      return `${n.shop} reminder: ${n.service} with ${n.barber} tomorrow (${day}) at ${time}.${where}${manage}`;
    case "remind_2h":
      return `See you soon, ${n.first_name}! ${n.service} with ${n.barber} today at ${time}.${where}`;
    case "cancelled":
      return `${n.shop}: Your ${n.service} with ${n.barber} on ${day} at ${time} is cancelled.${n.site_url ? " Book again: " + n.site_url : ""}`;
    case "barber_new":
      return `${n.shop}: New booking for you. ${n.service} on ${day} at ${time} with ${n.client_name}, ${prettyPhone(n.client_phone)}.${n.notes ? " Note: " + n.notes : ""}`;
    case "barber_cancelled":
      return `${n.shop}: Cancelled. ${n.client_name}'s ${n.service} on ${day} at ${time} is off your schedule.`;
    default:
      return null;
  }
}

const escHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));

function emailMessage(n: Due) {
  const { day, time } = when(n.starts_at, n.timezone);
  const end = when(n.ends_at, n.timezone).time;
  const isNew = n.kind === "barber_new";
  if (!isNew && n.kind !== "barber_cancelled") return null;
  const subject = isNew
    ? `New booking: ${n.service}, ${day} at ${time}`
    : `Cancelled: ${n.client_name}, ${day} at ${time}`;
  const rows: [string, string][] = [
    ["Client", n.client_name],
    ["Phone", prettyPhone(n.client_phone)],
    ["Service", `${n.service} (${money(n.price_cents)})`],
    ["When", `${day}, ${time} to ${end}`],
  ];
  if (n.notes) rows.push(["Note", n.notes]);
  const lead = isNew ? `${n.barber}, you have a new booking from the website.` : `${n.barber}, this booking was cancelled and is off your schedule.`;
  const text = [lead, "", ...rows.map(([k, v]) => `${k}: ${v}`), "", `${n.shop}${n.address ? " · " + n.address : ""}`].join("\n");
  const tel = (n.client_phone ?? "").replace(/[^\d+]/g, "");
  const html = `<div style="font-family:-apple-system,Segoe UI,Arial,sans-serif;font-size:15px;color:#111">
<p>${escHtml(lead)}</p><table style="border-collapse:collapse">${rows.map(([k, v]) =>
    `<tr><td style="padding:4px 14px 4px 0;color:#666">${escHtml(k)}</td><td style="padding:4px 0"><b>${
      k === "Phone" && tel ? `<a href="tel:${escHtml(tel)}">${escHtml(v)}</a>` : escHtml(v)}</b></td></tr>`).join("")}</table>
<p style="color:#666;font-size:13px">${escHtml(n.shop)}${n.address ? " · " + escHtml(n.address) : ""}</p></div>`;
  return { subject, text, html };
}

async function sendSms(to: string, body: string) {
  const sid = Deno.env.get("TWILIO_ACCOUNT_SID")!;
  const token = Deno.env.get("TWILIO_AUTH_TOKEN")!;
  const from = Deno.env.get("TWILIO_FROM")!; // +1XXXXXXXXXX or a Messaging Service SID (MG...)
  const form = new URLSearchParams({ To: to, Body: body });
  if (from.startsWith("MG")) form.set("MessagingServiceSid", from); else form.set("From", from);
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
    method: "POST",
    headers: { Authorization: "Basic " + btoa(`${sid}:${token}`), "Content-Type": "application/x-www-form-urlencoded" },
    body: form,
  });
  const json = await res.json().catch(() => ({}));
  return { ok: res.ok, code: json?.code as number | undefined, error: json?.message as string | undefined };
}

async function sendEmail(to: string, msg: { subject: string; text: string; html: string }) {
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${Deno.env.get("RESEND_API_KEY")}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: Deno.env.get("ALERT_FROM"), to: [to], subject: msg.subject, text: msg.text, html: msg.html }),
  });
  const json = await res.json().catch(() => ({}));
  // 4xx other than rate limits won't fix themselves on retry
  return { ok: res.ok, permanent: res.status >= 400 && res.status < 500 && res.status !== 429, error: `${res.status} ${json?.message ?? ""}`.trim() };
}

Deno.serve(async (req) => {
  const secret = req.headers.get("x-cron-secret") ?? "";
  const { data: valid } = await supabase.rpc("check_cron_secret", { p_secret: secret });
  if (!valid) return new Response("forbidden", { status: 403 });

  const smsReady = ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_FROM"].every((k) => !!Deno.env.get(k));
  const emailReady = ["RESEND_API_KEY", "ALERT_FROM"].every((k) => !!Deno.env.get(k));
  if (!smsReady && !emailReady) {
    // Leave messages queued until a sender is set up; stale ones are skipped automatically later.
    return Response.json({ sent: 0, note: "no_sender_configured" });
  }
  const channel = smsReady && emailReady ? null : smsReady ? "sms" : "email";

  const { data, error } = await supabase.rpc("claim_due_notifications", { p_limit: 50, p_channel: channel });
  if (error) return Response.json({ error: error.message }, { status: 500 });

  let sent = 0, failed = 0;
  for (const n of (data ?? []) as Due[]) {
    if (n.channel === "email") {
      const msg = emailMessage(n);
      if (!msg || !n.email) {
        await supabase.rpc("mark_notification", { p_id: n.id, p_status: "skipped", p_error: "no_message_or_email" });
        continue;
      }
      const r = await sendEmail(n.email, msg);
      if (r.ok) { sent++; await supabase.rpc("mark_notification", { p_id: n.id, p_status: "sent" }); }
      else { failed++; await supabase.rpc("mark_notification", { p_id: n.id, p_status: r.permanent ? "failed" : "pending", p_error: r.error }); }
      continue;
    }

    const body = message(n);
    if (!body || !n.phone?.startsWith("+")) {
      await supabase.rpc("mark_notification", { p_id: n.id, p_status: "skipped", p_error: "no_message_or_phone" });
      continue;
    }
    const r = await sendSms(n.phone, body);
    if (r.ok) {
      sent++;
      await supabase.rpc("mark_notification", { p_id: n.id, p_status: "sent" });
    } else {
      failed++;
      if (r.code === 21610 && !n.kind.startsWith("barber_")) await supabase.rpc("sms_opt_out", { p_phone: n.phone }); // client texted STOP
      // permanent errors are marked failed; others go back to pending for a retry (max 5 attempts)
      const permanent = r.code !== undefined && [21211, 21610, 21612, 21614, 21408].includes(r.code);
      await supabase.rpc("mark_notification", { p_id: n.id, p_status: permanent ? "failed" : "pending", p_error: `${r.code ?? ""} ${r.error ?? ""}`.trim() });
    }
  }
  return Response.json({ sent, failed });
});
