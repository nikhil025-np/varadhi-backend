const supabase = require('../config/supabase');

async function requireAuth(req, res, next) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Missing authorization header' });
  }

  const token = header.split(' ')[1];

  const { data: { user }, error } = await supabase.auth.getUser(token);
  if (error || !user) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }

  // Attach user to request for downstream handlers
  req.user = user;
  next();
}

async function requireRole(role) {
  return async (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Not authenticated' });

    const { data, error } = await supabase
      .from('users')
      .select('role')
      .eq('id', req.user.id)
      .single();

    if (error || !data) return res.status(403).json({ error: 'User not found' });
    if (data.role !== role) return res.status(403).json({ error: `Requires ${role} role` });

    req.userRole = data.role;
    next();
  };
}

module.exports = { requireAuth, requireRole };
