import crypto from 'crypto';
import { createClient } from '@supabase/supabase-js';

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const PAYNOW_INTEGRATION_KEY = process.env.PAYNOW_INTEGRATION_KEY;

const supabaseAdmin = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

// Server-side catalog prices (USD) for subscription tiers
const SUBSCRIPTION_PRICES_USD = {
  'O-Level|Physics': 3,
  'O-Level|Chemistry': 3,
  'O-Level|Chemistry,Physics': 5,
  'O-Level|Physics,Chemistry': 5,
  'A-Level|Physics': 5,
  'A-Level|Chemistry': 5,
  'A-Level|Chemistry,Physics': 8,
  'A-Level|Physics,Chemistry': 8
};

function parsePaynowBody(rawBody, contentType = '') {
  if (typeof rawBody === 'object' && rawBody !== null) {
    return rawBody;
  }
  const text = String(rawBody || '');
  if (contentType.includes('application/json')) {
    try {
      return JSON.parse(text);
    } catch {
      return {};
    }
  }
  const params = new URLSearchParams(text);
  const obj = {};
  for (const [k, v] of params.entries()) {
    obj[k] = v;
  }
  return obj;
}

function verifyPaynowHash(payload) {
  if (!PAYNOW_INTEGRATION_KEY) return false;
  const receivedHash = String(payload.hash || payload.Hash || '').trim().toUpperCase();
  if (!receivedHash) return false;

  const orderedKeys = Object.keys(payload)
    .filter((k) => k.toLowerCase() !== 'hash')
    .sort((a, b) => a.localeCompare(b));

  const message =
    orderedKeys.map((k) => String(payload[k] ?? '')).join('') + PAYNOW_INTEGRATION_KEY;

  const expectedHash = crypto
    .createHash('sha512')
    .update(message, 'utf8')
    .digest('hex')
    .toUpperCase();

  const a = Buffer.from(receivedHash, 'utf8');
  const b = Buffer.from(expectedHash, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function normalizeStatus(rawStatus = '') {
  const s = String(rawStatus || '').trim().toLowerCase();
  if (['paid', 'awaiting delivery', 'delivered'].includes(s)) return 'paid';
  if (['cancelled', 'canceled'].includes(s)) return 'cancelled';
  if (['refunded', 'reversed', 'chargeback'].includes(s)) return 'reversed';
  if (['failed', 'error', 'disputed'].includes(s)) return 'failed';
  return 'pending';
}

async function flagAdminAttention(source, reference, reason, payload) {
  try {
    await supabaseAdmin.from('admin_needs_attention').insert({
      source,
      reference,
      reason,
      payload,
      created_at: new Date().toISOString()
    });
  } catch (err) {
    console.error('Failed to insert admin_needs_attention:', err?.message || err);
  }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const rawBody = Buffer.concat(chunks).toString('utf8');
    const payload = parsePaynowBody(rawBody, req.headers['content-type'] || '');

    if (!verifyPaynowHash(payload)) {
      await flagAdminAttention('paynow-webhook', payload.reference || 'unknown', 'invalid_hash', payload);
      return res.status(401).json({ error: 'Invalid Paynow signature' });
    }

    const reference = String(payload.reference || '').trim();
    const paynowRef = String(payload.paynowreference || payload.pollurl || '').trim() || null;
    const pollUrl = String(payload.pollurl || '').trim() || null;
    const currency = String(payload.currency || 'USD').trim().toUpperCase();
    const amount = Number(payload.amount);
    const status = normalizeStatus(payload.status);

    if (!reference) {
      return res.status(400).json({ error: 'Missing reference' });
    }

    // 1. Subscription payment branch (reference format: sub_<subscriptionId>)
    if (reference.startsWith('sub_')) {
      const subId = reference.replace(/^sub_/, '');
      const { data: sub, error } = await supabaseAdmin
        .from('subscriptions')
        .select('*')
        .eq('id', subId)
        .maybeSingle();

      if (error || !sub) {
        await flagAdminAttention('paynow-webhook', reference, 'subscription_not_found', payload);
        return res.status(404).json({ error: 'Subscription not found' });
      }

      const alreadyConfirmed = sub.status === 'active';
      const subjectKey = Array.isArray(sub.subjects)
        ? [...sub.subjects].sort().join(',')
        : String(sub.subjects || '');
      const expectedAmount = SUBSCRIPTION_PRICES_USD[`${sub.level}|${subjectKey}`];

      if (status === 'paid') {
        if (currency !== 'USD' || (expectedAmount !== undefined && Math.abs(amount - expectedAmount) > 0.01)) {
          await flagAdminAttention('paynow-webhook', reference, 'amount_or_currency_mismatch', {
            expectedAmount,
            amount,
            currency,
            payload
          });
          return res.status(409).json({ error: 'Payment amount or currency mismatch' });
        }

        if (!alreadyConfirmed) {
          const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
          await supabaseAdmin
            .from('subscriptions')
            .update({
              status: 'active',
              expires_at: expiresAt,
              poll_url: pollUrl || sub.poll_url || null,
              raw_callback: payload,
              updated_at: new Date().toISOString()
            })
            .eq('id', subId);

          const { error: profErr } = await supabaseAdmin
            .from('profiles')
            .update({ access_tier: sub.tier || sub.level })
            .eq('id', sub.student_id);

          if (profErr) {
            await flagAdminAttention('paynow-webhook', reference, 'profile_tier_sync_failed', {
              student_id: sub.student_id,
              error: profErr.message
            });
          }
        }
      } else if (status === 'reversed' || status === 'failed' || status === 'cancelled') {
        await supabaseAdmin
          .from('subscriptions')
          .update({
            status: status === 'reversed' ? 'reversed' : 'inactive',
            raw_callback: payload,
            updated_at: new Date().toISOString()
          })
          .eq('id', subId);

        if (status === 'reversed') {
          await supabaseAdmin
            .from('profiles')
            .update({ access_tier: null })
            .eq('id', sub.student_id);

          if (alreadyConfirmed && Number(amount) > 0) {
            await supabaseAdmin.from('booking_refunds').insert({
              booking_type: 'subscription',
              booking_id: sub.id,
              student_id: sub.student_id,
              paynow_transaction_ref: paynowRef,
              amount_usd: Number(amount),
              reason: 'paynow_reversed',
              status: 'processed'
            });
          }
        }
      }

      return res.status(200).json({ ok: true, alreadyConfirmed });
    }

    // 2. 1-on-1 booking branch (reference format: ooo_<bookingId>)
    if (reference.startsWith('ooo_')) {
      const bookingId = reference.replace(/^ooo_/, '');
      const { data: booking, error } = await supabaseAdmin
        .from('one_on_one_bookings')
        .select('*')
        .eq('id', bookingId)
        .maybeSingle();

      if (error || !booking) {
        await flagAdminAttention('paynow-webhook', reference, 'ooo_booking_not_found', payload);
        return res.status(404).json({ error: '1-on-1 booking not found' });
      }

      const alreadyConfirmed = ['paid', 'confirmed'].includes(String(booking.status || '').toLowerCase());
      const expectedAmount = Number(booking.total_amount);

      if (status === 'paid') {
        if (currency !== 'USD' || Math.abs(amount - expectedAmount) > 0.01) {
          await flagAdminAttention('paynow-webhook', reference, 'ooo_amount_mismatch', {
            expectedAmount,
            amount,
            currency,
            payload
          });
          return res.status(409).json({ error: 'Payment amount or currency mismatch' });
        }

        if (!alreadyConfirmed) {
          await supabaseAdmin
            .from('one_on_one_bookings')
            .update({
              status: 'paid',
              poll_url: pollUrl || booking.poll_url || null,
              raw_callback: payload,
              updated_at: new Date().toISOString()
            })
            .eq('id', bookingId);
        }
      } else if (status === 'reversed' || status === 'cancelled' || status === 'failed') {
        await supabaseAdmin
          .from('one_on_one_bookings')
          .update({
            status: status === 'reversed' ? 'reversed' : 'cancelled',
            raw_callback: payload,
            updated_at: new Date().toISOString()
          })
          .eq('id', bookingId);

        if (status === 'reversed' && alreadyConfirmed) {
          await supabaseAdmin.from('booking_refunds').insert({
            booking_type: 'one_on_one',
            booking_id: booking.id,
            student_id: booking.user_id,
            paynow_transaction_ref: paynowRef,
            amount_usd: expectedAmount,
            reason: 'paynow_reversed',
            status: 'processed'
          });
        }
      }

      return res.status(200).json({ ok: true, alreadyConfirmed });
    }

    // 3. Group booking branch (reference format: grp_<bookingId>)
    const bookingId = reference.replace(/^grp_/, '');
    const { data: grp, error } = await supabaseAdmin
      .from('bookings')
      .select('*')
      .eq('id', bookingId)
      .maybeSingle();

    if (error || !grp) {
      await flagAdminAttention('paynow-webhook', reference, 'group_booking_not_found', payload);
      return res.status(404).json({ error: 'Group booking not found' });
    }

    const alreadyConfirmed = String(grp.status || '').toLowerCase() === 'confirmed';
    const expectedAmount = Number(grp.amount ?? 0);

    if (status === 'paid') {
      if (currency !== 'USD' || (expectedAmount > 0 && Math.abs(amount - expectedAmount) > 0.01)) {
        await flagAdminAttention('paynow-webhook', reference, 'group_amount_mismatch', {
          expectedAmount,
          amount,
          currency,
          payload
        });
        return res.status(409).json({ error: 'Payment amount or currency mismatch' });
      }

      if (!alreadyConfirmed) {
        await supabaseAdmin
          .from('bookings')
          .update({
            status: 'confirmed',
            raw_callback: payload,
            updated_at: new Date().toISOString()
          })
          .eq('id', bookingId);
      }
    } else if (status === 'reversed' || status === 'cancelled' || status === 'failed') {
      await supabaseAdmin
        .from('bookings')
        .update({
          status: status === 'reversed' ? 'reversed' : 'cancelled',
          raw_callback: payload,
          updated_at: new Date().toISOString()
        })
        .eq('id', bookingId);

      if (status === 'reversed' && alreadyConfirmed) {
        await supabaseAdmin.from('booking_refunds').insert({
          booking_type: 'group',
          booking_id: grp.id,
          student_id: grp.student_id,
          paynow_transaction_ref: paynowRef,
          amount_usd: expectedAmount,
          reason: 'paynow_reversed',
          status: 'processed'
        });
      }
    }

    return res.status(200).json({ ok: true, alreadyConfirmed });
  } catch (err) {
    console.error('Webhook error:', err);
    return res.status(500).json({ error: 'Webhook processing failed' });
  }
}
