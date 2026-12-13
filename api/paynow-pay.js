import { createClient } from '@supabase/supabase-js';
import { Paynow } from 'paynow';

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

function calculateExpectedPrice(level, subjects) {
  const isDual = subjects.includes('Physics') && subjects.includes('Chemistry');
  if (level === 'O-Level') return isDual ? 5 : 3;
  if (level === 'A-Level') return isDual ? 8 : 5;
  return 0;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  try {
    if (!process.env.PAYNOW_INTEGRATION_ID || !process.env.PAYNOW_INTEGRATION_KEY) {
      return res.status(500).json({ error: 'Paynow credentials are not configured on the server.' });
    }

    const paynow = new Paynow(
      process.env.PAYNOW_INTEGRATION_ID,
      process.env.PAYNOW_INTEGRATION_KEY
    );

    const protocol = req.headers['x-forwarded-proto'] || 'https';
    const baseUrl = `${protocol}://${req.headers.host}`;
    paynow.resultUrl = `${baseUrl}/api/paynow-webhook`;
    paynow.returnUrl = `${baseUrl}/`;

    const body = req.body || {};
    const cleanPhone = typeof body.phone === 'string' ? body.phone.trim() : '';
    const paymentMethod =
      typeof body.method === 'string' && body.method.trim()
        ? body.method.trim().toLowerCase()
        : 'ecocash';

    // BRANCH A: Session Booking Payment (1-on-1 or Group Slot from index.html)
    if (body.slotId || body.slotTitle) {
      const { userId, slotId, slotTitle, amount, studentNotes } = body;
      const numericAmount = Number(amount);

      if (!userId || !slotTitle || !numericAmount || numericAmount <= 0) {
        return res.status(400).json({ error: 'Missing required booking payment parameters.' });
      }

      // Look up student email from Auth if available
      let payerEmail = 'student@stepupscience.com';
      const { data: userData } = await supabase.auth.admin.getUserById(userId);
      if (userData?.user?.email) {
        payerEmail = userData.user.email;
      }

      const uniqueRef = `BKG-${Date.now()}-${Math.floor(Math.random() * 10000)}`;
      const payment = paynow.createPayment(uniqueRef, payerEmail);
      payment.add(slotTitle, numericAmount);

      let response;
      if (cleanPhone) {
        response = await paynow.sendMobile(payment, cleanPhone, paymentMethod);
      } else {
        response = await paynow.send(payment);
      }

      if (!response || typeof response !== 'object') {
        return res.status(502).json({
          error: `Empty response received from Paynow (value: ${String(response)}).`
        });
      }

      if (!response.success) {
        return res.status(400).json({
          error: response.error || `Paynow declined request: ${JSON.stringify(response)}`
        });
      }

      const isOneOnOne = String(slotId || '').startsWith('ooo_');
      const oneOnOneId = isOneOnOne ? String(slotId).replace('ooo_', '') : null;

      // Save pending booking record if your `bookings` table exists
      const { error: bookingInsertError } = await supabase.from('bookings').insert({
        student_id: userId,
        slot_id: isOneOnOne ? null : slotId,
        one_on_one_id: oneOnOneId,
        title: slotTitle,
        notes: studentNotes || null,
        amount: numericAmount,
        status: 'pending',
        paynow_ref: uniqueRef,
        poll_url: response.pollUrl || null
      });

      // Ignore table/column error only if you haven't created a `bookings` table yet,
      // otherwise surface real errors
      if (bookingInsertError && bookingInsertError.code !== '42P01') {
        console.warn('Bookings insert warning:', bookingInsertError.message);
      }

      return res.status(200).json({
        success: true,
        reference: uniqueRef,
        redirectUrl: response.redirectUrl,
        pollUrl: response.pollUrl,
        instructions: response.instructions
      });
    }

    // BRANCH B: Subject Subscription Payment
    const { userId, email, level, subjects, amount } = body;

    if (!userId || !email || !level || !subjects || !Array.isArray(subjects) || subjects.length === 0) {
      return res.status(400).json({ error: 'Missing required parameters.' });
    }

    const expectedPrice = calculateExpectedPrice(level, subjects);
    if (Number(amount) !== expectedPrice) {
      return res.status(400).json({ error: 'Invalid price calculation.' });
    }

    const uniqueRef = `SUS-${Date.now()}-${Math.floor(Math.random() * 10000)}`;
    const title = `${level} ${subjects.join(' + ')} Access`;
    const payment = paynow.createPayment(uniqueRef, email);
    payment.add(title, expectedPrice);

    let response;
    if (cleanPhone) {
      response = await paynow.sendMobile(payment, cleanPhone, paymentMethod);
      if (!response || !response.success) {
        const fallbackResponse = await paynow.send(payment);
        if (fallbackResponse) {
          response = fallbackResponse;
        }
      }
    } else {
      response = await paynow.send(payment);
    }

    if (!response || typeof response !== 'object') {
      return res.status(502).json({
        error: `Empty response received from Paynow (value: ${String(response)}).`
      });
    }

    if (response.success) {
      const planCode = `${level.toLowerCase()}-${subjects.map(s => s.toLowerCase()).join('-')}`;

      const { error: dbError } = await supabase.from('subscriptions').insert({
        student_id: userId,
        student_email: email,
        phone: cleanPhone || null,
        plan_code: planCode,
        tier: subjects.length > 1 ? 'Tier 2' : 'Tier 1',
        amount: expectedPrice,
        status: 'pending',
        paynow_ref: uniqueRef,
        poll_url: response.pollUrl || null
      });

      if (dbError) throw dbError;

      return res.status(200).json({
        success: true,
        redirectUrl: response.redirectUrl,
        pollUrl: response.pollUrl,
        instructions: response.instructions
      });
    } else {
      return res.status(400).json({
        error: response.error || `Paynow declined request: ${JSON.stringify(response)}`
      });
    }
  } catch (err) {
    console.error('Paynow Init Error:', err);
    return res.status(500).json({ error: err.message || 'Server error initiating payment.' });
  }
}
