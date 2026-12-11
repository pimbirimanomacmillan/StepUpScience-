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

    const parsed = paynow.parse(rawBody);
    const reference = parsed.reference || req.body?.reference;
    const paymentStatus = (parsed.status || req.body?.status || '').toLowerCase();

    if (!reference) {
      return res.status(400).send('Missing reference in callback');
    }

    // Find the matching row in subscriptions using paynow_ref
    const { data: subRecord, error: findError } = await supabase
      .from('subscriptions')
      .select('*')
      .eq('paynow_ref', reference)
      .single();

    if (findError || !subRecord) {
      console.error('Subscription record not found for paynow_ref:', reference);
      return res.status(404).send('Subscription record not found.');
    }

    // Save raw_callback immediately so you have a full audit trail
    if (paymentStatus === 'paid' || parsed.paid) {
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

      return res.status(200).send('Subscription Activated Successfully');
    }

    // Log non-paid status updates (e.g., Sent, Cancelled, Failed)
    await supabase
      .from('subscriptions')
      .update({
        raw_callback: req.body || parsed
      })
      .eq('id', subRecord.id);

    return res.status(200).send(`Callback logged with status: ${paymentStatus}`);
  } catch (err) {
    console.error('Paynow Webhook Error:', err);
    return res.status(500).send(err.message);
  }
}
