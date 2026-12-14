import { createClient } from '@supabase/supabase-js';
import { Paynow } from 'paynow';

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).send('Method Not Allowed');
  }

  try {
    const paynow = new Paynow(
      process.env.PAYNOW_INTEGRATION_ID,
      process.env.PAYNOW_INTEGRATION_KEY
    );

    const rawBody = typeof req.body === 'string'
      ? req.body
      : new URLSearchParams(req.body || {}).toString();

    const parsed = paynow.parse(rawBody) || {};
    const reference = parsed.reference || req.body?.reference;
    const paymentStatus = String(parsed.status || req.body?.status || '').toLowerCase();

    if (!reference) {
      return res.status(400).send('Missing reference in callback');
    }

    const isPaid = paymentStatus === 'paid' || Boolean(parsed.paid);

    // 1. Check `subscriptions` first
    const { data: subRecord } = await supabase
      .from('subscriptions')
      .select('*')
      .eq('paynow_ref', reference)
      .maybeSingle();

    if (subRecord) {
      if (isPaid) {
        const { error: updateError } = await supabase
          .from('subscriptions')
          .update({
            status: 'active',
            activated_at: new Date().toISOString(),
            raw_callback: req.body || parsed
          })
          .eq('id', subRecord.id);

        if (updateError) {
          console.error('Error activating subscription:', updateError);
          return res.status(500).send('Error activating subscription.');
        }

        if (subRecord.student_id && subRecord.tier) {
          await supabase
            .from('profiles')
            .update({ access_tier: subRecord.tier })
            .eq('id', subRecord.student_id);
        }

        return res.status(200).send('Subscription Activated Successfully');
      }

      await supabase
        .from('subscriptions')
        .update({ raw_callback: req.body || parsed })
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

    if (isPaid) {
      const alreadyConfirmed = bookingRecord.status === 'confirmed';

      if (!alreadyConfirmed) {
        const { error: bookingUpdateError } = await supabase
          .from('bookings')
          .update({ status: 'confirmed' })
          .eq('id', bookingRecord.id);

        if (bookingUpdateError) {
          console.error('Error confirming booking:', bookingUpdateError);
          return res.status(500).send('Error confirming booking.');
        }
      }

      if (bookingRecord.one_on_one_id) {
        await supabase
          .from('one_on_one_bookings')
          .update({ status: 'paid' })
          .eq('id', bookingRecord.one_on_one_id);
      }

      if (bookingRecord.slot_id && !alreadyConfirmed) {
        const { data: slotRow } = await supabase
          .from('booking_slots')
          .select('booked_count')
          .eq('id', bookingRecord.slot_id)
          .maybeSingle();

        if (slotRow) {
          await supabase
            .from('booking_slots')
            .update({ booked_count: (slotRow.booked_count || 0) + 1 })
            .eq('id', bookingRecord.slot_id);
        }
      }

      return res.status(200).send('Booking Confirmed Successfully');
    }

    return res.status(200).send(`Booking callback logged with status: ${paymentStatus}`);
  } catch (err) {
    console.error('Paynow Webhook Error:', err);
    return res.status(500).send(err.message);
  }
}
