import crypto from 'crypto';
import { createClient } from '@supabase/supabase-js';
import { Paynow } from 'paynow';

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

function verifyPaynowHash(parsed, integrationKey) {
  if (!parsed || !parsed.hash || !integrationKey) return true;

  const entries = Object.entries(parsed)
    .filter(([key, val]) => key.toLowerCase() !== 'hash' && val !== undefined && val !== null)
    .sort(([a], [b]) => a.localeCompare(b));

  const payload = entries.map(([, val]) => String(val)).join('') + integrationKey;
  const expectedHex = crypto.createHash('sha512').update(payload).digest('hex').toLowerCase();
  const expectedBase64 = crypto.createHash('sha512').update(payload).digest('base64');
  const received = String(parsed.hash).trim();

  return received.toLowerCase() === expectedHex || received === expectedBase64;
}

function amountsMatch(expected, received) {
  if (expected === undefined || expected === null || Number.isNaN(Number(expected))) {
    return true;
  }
  if (received === undefined || received === null || received === '') {
    return true;
  }
  return Math.abs(Number(expected) - Number(received)) <= 0.01;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).send('Method Not Allowed');
  }

  try {
    const integrationKey = process.env.PAYNOW_INTEGRATION_KEY;
    const paynow = new Paynow(
      process.env.PAYNOW_INTEGRATION_ID,
      integrationKey
    );

    const rawBody = typeof req.body === 'string'
      ? req.body
      : new URLSearchParams(req.body || {}).toString();

    const parsed = paynow.parse(rawBody) || {};
    const reference = parsed.reference || req.body?.reference;
    const paymentStatus = String(parsed.status || req.body?.status || '').toLowerCase();
    const paynowReference = parsed.paynowreference || parsed.pollurl || req.body?.paynowreference || null;
    const receivedAmount = parsed.amount ?? req.body?.amount;

    if (!reference) {
      return res.status(400).send('Missing reference in callback');
    }

    if (!verifyPaynowHash(parsed, integrationKey)) {
      console.error('Invalid Paynow callback hash for reference:', reference);
      return res.status(401).send('Invalid callback signature');
    }

    const isPaid = paymentStatus === 'paid' || Boolean(parsed.paid);
    const callbackMeta = {
      status: paymentStatus,
      paynow_reference: paynowReference,
      amount: receivedAmount ?? null,
      received_at: new Date().toISOString(),
      payload: req.body || parsed
    };

    // 1. Check `subscriptions` first
    const { data: subRecord } = await supabase
      .from('subscriptions')
      .select('*')
      .eq('paynow_ref', reference)
      .maybeSingle();

    if (subRecord) {
      const expectedSubAmount = subRecord.amount ?? subRecord.price ?? null;
      if (isPaid && !amountsMatch(expectedSubAmount, receivedAmount)) {
        console.error('Subscription amount mismatch:', { reference, expectedSubAmount, receivedAmount });
        await supabase
          .from('subscriptions')
          .update({
            status: 'amount_mismatch_review',
            raw_callback: callbackMeta
          })
          .eq('id', subRecord.id);
        return res.status(400).send('Payment amount mismatch');
      }

      if (isPaid) {
        const alreadyActive = subRecord.status === 'active';
        const durationDays = Number(subRecord.duration_days || 30);
        const now = new Date();
        const expiresAt = new Date(now.getTime() + durationDays * 24 * 60 * 60 * 1000).toISOString();

        if (!alreadyActive) {
          const { error: updateError } = await supabase
            .from('subscriptions')
            .update({
              status: 'active',
              activated_at: subRecord.activated_at || now.toISOString(),
              expires_at: subRecord.expires_at || expiresAt,
              paynow_transaction_ref: paynowReference || subRecord.paynow_transaction_ref || null,
              raw_callback: callbackMeta
            })
            .eq('id', subRecord.id);

          if (updateError) {
            console.error('Error activating subscription:', updateError);
            return res.status(500).send('Error activating subscription.');
          }
        } else {
          await supabase
            .from('subscriptions')
            .update({
              paynow_transaction_ref: paynowReference || subRecord.paynow_transaction_ref || null,
              raw_callback: callbackMeta
            })
            .eq('id', subRecord.id);
        }

        if (subRecord.student_id && subRecord.tier) {
          const { error: profileError } = await supabase
            .from('profiles')
            .update({ access_tier: subRecord.tier })
            .eq('id', subRecord.student_id);

          if (profileError) {
            console.error('Audit alert - failed to sync profile access_tier:', {
              subscriptionId: subRecord.id,
              studentId: subRecord.student_id,
              profileError
            });
          }
        }

        return res.status(200).send('Subscription Activated Successfully');
      }

      const nextSubStatus =
        subRecord.status === 'active'
          ? 'active'
          : ['cancelled', 'failed', 'refunded', 'reversed'].includes(paymentStatus)
            ? paymentStatus
            : subRecord.status;

      await supabase
        .from('subscriptions')
        .update({
          status: nextSubStatus,
          paynow_transaction_ref: paynowReference || subRecord.paynow_transaction_ref || null,
          raw_callback: callbackMeta
        })
        .eq('id', subRecord.id);

      return res.status(200).send(`Callback logged with status: ${paymentStatus}`);
    }

    // 2. Otherwise check `bookings` (1-on-1 & Group session payments)
    const { data: bookingRecord, error: bookingFindError } = await supabase
      .from('bookings')
      .select('*')
      .eq('paynow_ref', reference)
      .maybeSingle();

    if (bookingFindError || !bookingRecord) {
      console.error('No subscription or booking found for paynow_ref:', reference);
      return res.status(404).send('Payment record not found.');
    }

    const expectedBookingAmount = bookingRecord.amount ?? bookingRecord.total_amount ?? null;
    if (isPaid && !amountsMatch(expectedBookingAmount, receivedAmount)) {
      console.error('Booking amount mismatch:', { reference, expectedBookingAmount, receivedAmount });
      await supabase
        .from('bookings')
        .update({
          status: 'amount_mismatch_review',
          raw_callback: callbackMeta
        })
        .eq('id', bookingRecord.id);
      return res.status(400).send('Payment amount mismatch');
    }

    if (isPaid) {
      const alreadyConfirmed = bookingRecord.status === 'confirmed';

      if (bookingRecord.slot_id && !alreadyConfirmed) {
        const { data: claimedSlots, error: claimError } = await supabase
          .rpc('claim_booking_slot', { p_slot_id: bookingRecord.slot_id });

        if (claimError) {
          console.error('Error claiming booking slot:', claimError);
          return res.status(500).send('Error claiming booking slot.');
        }

        if (!claimedSlots || claimedSlots.length === 0) {
          await supabase
            .from('bookings')
            .update({
              status: 'overflow_refund_needed',
              paynow_transaction_ref: paynowReference || bookingRecord.paynow_transaction_ref || null,
              raw_callback: callbackMeta
            })
            .eq('id', bookingRecord.id);

          return res.status(200).send('Booking paid, but slot was full; flagged for refund/reassignment.');
        }
      }

      if (bookingRecord.one_on_one_id && !alreadyConfirmed) {
        const { error: releaseError } = await supabase
          .rpc('release_expired_one_on_one_holds', { p_minutes: 30 });

        if (releaseError) {
          console.error('Error releasing expired 1-on-1 holds:', releaseError);
        }

        const { data: targetSession, error: targetError } = await supabase
          .from('one_on_one_bookings')
          .select('id, session_date, session_time, duration_hours, status')
          .eq('id', bookingRecord.one_on_one_id)
          .maybeSingle();

        if (targetError) {
          console.error('Error fetching 1-on-1 booking:', targetError);
          return res.status(500).send('Error checking 1-on-1 booking.');
        }

        if (targetSession) {
          // 1. Exact date + time match check
          const { data: conflictingSessions, error: conflictError } = await supabase
            .from('one_on_one_bookings')
            .select('id')
            .eq('session_date', targetSession.session_date)
            .eq('session_time', targetSession.session_time)
            .in('status', ['paid', 'confirmed'])
            .neq('id', targetSession.id)
            .limit(1);

          if (conflictError) {
            console.error('Error checking 1-on-1 slot conflicts:', conflictError);
            return res.status(500).send('Error checking 1-on-1 slot availability.');
          }

          // 2. Duration overlap check against already-paid/confirmed 1-on-1 bookings
          const durationHours = Number(targetSession.duration_hours || 1);

          const { data: overlapsPaid, error: paidOverlapError } = await supabase
            .from('one_on_one_bookings')
            .select('id, session_time, duration_hours')
            .eq('session_date', targetSession.session_date)
            .in('status', ['paid', 'confirmed'])
            .neq('id', targetSession.id);

          if (paidOverlapError) {
            console.error('Error checking 1-on-1 duration overlaps:', paidOverlapError);
            return res.status(500).send('Error checking 1-on-1 duration overlaps.');
          }

          const toMinutes = (hhmm) => {
            const [h, m] = String(hhmm || '0:0').split(':').map(Number);
            return (h * 60) + (m || 0);
          };

          const newStart = toMinutes(targetSession.session_time);
          const newEnd = newStart + Math.round(durationHours * 60);

          const hasDurationOverlap = (overlapsPaid || []).some((row) => {
            const start = toMinutes(row.session_time);
            const end = start + Math.round(Number(row.duration_hours || 1) * 60);
            return start < newEnd && end > newStart;
          });

          if ((conflictingSessions && conflictingSessions.length > 0) || hasDurationOverlap) {
            await supabase
              .from('one_on_one_bookings')
              .update({ status: 'conflict_refund_needed' })
              .eq('id', targetSession.id);

            await supabase
              .from('bookings')
              .update({
                status: 'overflow_refund_needed',
                paynow_transaction_ref: paynowReference || bookingRecord.paynow_transaction_ref || null,
                raw_callback: callbackMeta
              })
              .eq('id', bookingRecord.id);

            return res.status(200).send('1-on-1 paid, but time slot overlaps an existing booking; flagged for refund/reschedule.');
          }
        }
      }

      if (!alreadyConfirmed) {
        const { error: bookingUpdateError } = await supabase
          .from('bookings')
          .update({
            status: 'confirmed',
            paynow_transaction_ref: paynowReference || bookingRecord.paynow_transaction_ref || null,
            raw_callback: callbackMeta
          })
          .eq('id', bookingRecord.id);

        if (bookingUpdateError) {
          console.error('Error confirming booking:', bookingUpdateError);
          return res.status(500).send('Error confirming booking.');
        }
      } else {
        await supabase
          .from('bookings')
          .update({
            paynow_transaction_ref: paynowReference || bookingRecord.paynow_transaction_ref || null,
            raw_callback: callbackMeta
          })
          .eq('id', bookingRecord.id);
      }

      if (bookingRecord.one_on_one_id) {
        await supabase
          .from('one_on_one_bookings')
          .update({ status: 'paid' })
          .eq('id', bookingRecord.one_on_one_id);
      }

      return res.status(200).send('Booking Confirmed Successfully');
    }

    const nextBookingStatus =
      bookingRecord.status === 'confirmed'
        ? 'confirmed'
        : ['cancelled', 'failed', 'refunded', 'reversed'].includes(paymentStatus)
          ? paymentStatus
          : bookingRecord.status;

    await supabase
      .from('bookings')
      .update({
        status: nextBookingStatus,
        paynow_transaction_ref: paynowReference || bookingRecord.paynow_transaction_ref || null,
        raw_callback: callbackMeta
      })
      .eq('id', bookingRecord.id);

    return res.status(200).send(`Booking callback logged with status: ${paymentStatus}`);
  } catch (err) {
    console.error('Paynow Webhook Error:', err);
    return res.status(500).send(err.message);
  }
}
