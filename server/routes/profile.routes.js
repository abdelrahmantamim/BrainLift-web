import express from 'express';
import { query } from '../db/index.js';
import { requireAuth, isServiceUnavailable, sendServiceUnavailable } from '../middleware/auth.middleware.js';
import { ensureProfile } from '../middleware/syncUser.middleware.js';
import { changePasswordHandlers } from './better-auth.routes.js';

const router = express.Router();

// Change password: the single implementation lives with the other credential
// endpoints; this path is the one the mobile app calls.
router.post('/change-password', ...changePasswordHandlers);

// Get user profile
router.get('/me', requireAuth, ensureProfile, async (req, res) => {
  try {
    // The profile row has the same id as the user
    const profileResult = await query(
      `SELECT p.*, u.email, u.name, u.id
       FROM profiles p
       JOIN "user" u ON u.id = $1
       WHERE p.id = $1::uuid`,
      [req.user.id]
    );
    
    if (profileResult.rows.length === 0) {
      return res.status(404).json({ 
        error: { message: 'Profile not found' } 
      });
    }
    
    const profile = profileResult.rows[0];
    
    res.json({
      id: profile.id,
      email: profile.email,
      name: profile.name,
      username: profile.full_name,
      avatar_url: profile.avatar_url,
      student_type: profile.student_type,
      chat_background_url: profile.chat_background_url,
      created_at: profile.created_at,
      updated_at: profile.updated_at
    });
    
  } catch (error) {
    if (isServiceUnavailable(error)) return sendServiceUnavailable(res);
    console.error('[Profile] Get profile error:', error);
    res.status(500).json({ 
      error: { message: 'Failed to get profile' } 
    });
  }
});

// Update user profile
router.patch('/me', requireAuth, ensureProfile, async (req, res) => {
  try {
    const { name, username, avatar_url } = req.body;
    const updates = [];
    const values = [];

    // `username` is the display name shown in the app; it is stored as the
    // profile's full_name (what GET /me returns as `username`).
    const displayName = username !== undefined ? username : name;
    if (displayName !== undefined) {
      values.push(displayName);
      updates.push(`full_name = $${values.length}`);
    }

    if (avatar_url !== undefined) {
      values.push(avatar_url);
      updates.push(`avatar_url = $${values.length}`);
    }

    if (updates.length === 0 && name === undefined) {
      return res.status(400).json({ 
        error: { message: 'No fields to update' } 
      });
    }

    if (updates.length > 0) {
      updates.push('updated_at = NOW()');
      values.push(req.user.id);
      await query(
        `UPDATE profiles SET ${updates.join(', ')} WHERE id = $${values.length}::uuid`,
        values
      );
    }

    // Also update user table if name was changed
    if (name !== undefined) {
      await query(
        'UPDATE "user" SET name = $1, "updatedAt" = NOW() WHERE id = $2',
        [name, req.user.id]
      );
    }
    
    res.json({ 
      success: true,
      message: 'Profile updated successfully'
    });
    
  } catch (error) {
    if (isServiceUnavailable(error)) return sendServiceUnavailable(res);
    console.error('[Profile] Update profile error:', error);
    res.status(500).json({ 
      error: { message: 'Failed to update profile' } 
    });
  }
});

export default router;