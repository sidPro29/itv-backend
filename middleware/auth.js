const jwt = require('jsonwebtoken');
const User = require('../models/User');

module.exports = async function(req, res, next) {
  // Get token from header
  const token = req.header('x-auth-token');

  // Check if no token
  if (!token) {
    return res.status(401).json({ msg: 'No token, authorization denied' });
  }

  // Verify token
  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    const dbUser = await User.findById(decoded.user.id).select('isPublished role');
    if (!dbUser) {
      return res.status(401).json({ msg: 'User account not found' });
    }
    if (dbUser.isPublished === false) {
      return res.status(403).json({
        msg: 'Your account has been disabled by an administrator.',
        accountDisabled: true
      });
    }
    req.user = { ...decoded.user, role: dbUser.role || decoded.user.role };
    next();
  } catch (err) {
    res.status(401).json({ msg: 'Token is not valid' });
  }
};
