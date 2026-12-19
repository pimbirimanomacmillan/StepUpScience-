import { createClient } from '@supabase/supabase-js';

const supabaseAdmin = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

function normalizeTier(val) {
  return String(val || '').trim().toLowerCase();
}

function hasTierAccess(userTier, requiredTier) {
  const req = normalizeTier(requiredTier);
  if (!req || req === 'free') return true;

  const current = normalizeTier(userTier);
  if (!current) return false;
  if (current === req) return true;
  if (current.includes('dual') || current.includes('all') || current.includes('full')) {
    return true;
  }
  return false;
}

function extractStoragePath(publicUrlOrPath) {
  const raw = String(publicUrlOrPath || '').trim();
  if (!raw) return '';
  if (!raw.startsWith('http://') && !raw.startsWith('https://')) {
    return raw.replace(/^\/+/, '');
  }
  const marker = '/object/public/protected-content/';
  const idx = raw.indexOf(marker);
  if (idx !== -1) {
    return decodeURIComponent(raw.slice(idx + marker.length).split('?')[0]);
  }
  return '';
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  try {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!token) {
      return res.status(401).json({ error: 'Missing authentication token.' });
    }

    const { data: authData, error: authError } = await supabaseAdmin.auth.getUser(token);
    if (authError || !authData?.user) {
      return res.status(401).json({ error: 'Invalid or expired session.' });
    }

    const { moduleId } = req.body || {};
    if (!moduleId) {
      return res.status(400).json({ error: 'Missing moduleId.' });
    }

    const { data: mod, error: modError } = await supabaseAdmin
      .from('modules')
      .select('id, title, level, subject, required_tier, storage_path, public_url, is_published')
      .eq('id', moduleId)
      .maybeSingle();

    if (modError || !mod || !mod.is_published) {
      return res.status(404).json({ error: 'Module not found.' });
    }

    const requiredTier = mod.required_tier || 'FREE';
    if (normalizeTier(requiredTier) !== 'free') {
      const userId = authData.user.id;
      const nowIso = new Date().toISOString();

      const [{ data: activeSubs }, { data: profile }] = await Promise.all([
        supabaseAdmin
          .from('subscriptions')
          .select('tier, status, expires_at')
          .eq('student_id', userId)
          .eq('status', 'active'),
        supabaseAdmin
          .from('profiles')
          .select('access_tier')
          .eq('id', userId)
          .maybeSingle()
      ]);

      const validSubTiers = (activeSubs || [])
        .filter((s) => !s.expires_at || s.expires_at > nowIso)
        .map((s) => s.tier);

      const allowed =
        validSubTiers.some((t) => hasTierAccess(t, requiredTier)) ||
        (validSubTiers.length > 0 && hasTierAccess(profile?.access_tier, requiredTier));

      if (!allowed) {
        return res.status(403).json({ error: 'Active subscription required for this module.' });
      }
    }

    const storagePath = (mod.storage_path || extractStoragePath(mod.public_url)).trim();
    if (!storagePath) {
      return res.status(400).json({ error: 'No storage file path configured for this module.' });
    }

    const { data: signed, error: signError } = await supabaseAdmin.storage
      .from('protected-content')
      .createSignedUrl(storagePath, 60);

    if (signError || !signed?.signedUrl) {
      console.error('Signed URL error:', signError);
      return res.status(500).json({ error: 'Could not generate secure document link.' });
    }

    return res.status(200).json({ signedUrl: signed.signedUrl });
  } catch (err) {
    console.error('signed-pdf error:', err);
    return res.status(500).json({ error: 'Server error generating signed URL.' });
  }
}
