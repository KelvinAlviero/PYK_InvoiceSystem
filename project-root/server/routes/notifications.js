import express from 'express';
import { query } from '../db.js';
import { HttpError, requireLogin, requireRole } from '../lib/auth.js';

// In-app notifications to vendors (stand-in for email). Vendors see their own
// company's; admins see the full log of everything that was "sent".
export const notificationsRouter = express.Router();

// GET /api/notifications  vendor: own messages + unread count; admin: full log
notificationsRouter.get('/', requireRole('vendor', 'admin'), async (req, res) => {
    const isVendor = req.user.role === 'vendor';
    const { rows } = await query(
        `SELECT n.id::text, n.kind, n.subject, n.body, n.created_at, n.read_at,
                n.invoice_id::text, i.invoice_code, c.vendor_code, c.vendor_name, c.company_email
           FROM notifications n
           JOIN companies c ON c.id = n.company_id
           LEFT JOIN invoices i ON i.id = n.invoice_id
          WHERE ${isVendor ? 'n.company_id = $1' : 'TRUE'}
          ORDER BY n.created_at DESC, n.id DESC
          LIMIT 300`,
        isVendor ? [req.user.company_id] : []
    );
    res.json({
        unread: rows.filter((row) => !row.read_at).length,
        notifications: rows
    });
});

// ---------------------------------------------------------------------------
// Inbox: each signed-in user's own messages.
//   vendor:                 messages about one of their company's invoices
//                           (Sesuai / Tidak Sesuai / Lunas), newest first.
//   verification, treasury: nothing yet. Their messages will be added later;
//   admin                   add a branch to inboxFor() when they exist.
// (GET / above stays the admin's full notification log.)
// ---------------------------------------------------------------------------

async function inboxFor(user) {
    if (user.role === 'vendor') {
        const { rows } = await query(
            `SELECT n.id::text, n.kind, n.subject, n.body, n.created_at, n.read_at,
                    n.invoice_id::text, i.invoice_code, i.status AS invoice_status
               FROM notifications n
               JOIN invoices i ON i.id = n.invoice_id
              WHERE n.company_id = $1
              ORDER BY n.created_at DESC, n.id DESC
              LIMIT 300`,
            [user.company_id]
        );
        return { available: true, messages: rows };
    }
    return { available: false, messages: [] };
}

// GET /api/notifications/inbox  -> { available, unread, messages }
notificationsRouter.get('/inbox', requireLogin, async (req, res) => {
    const inbox = await inboxFor(req.user);
    res.json({ ...inbox, unread: inbox.messages.filter((m) => !m.read_at).length });
});

// POST /api/notifications/read-all  (vendor: every message of their company)
notificationsRouter.post('/read-all', requireRole('vendor'), async (req, res) => {
    await query(
        'UPDATE notifications SET read_at = now() WHERE company_id = $1 AND read_at IS NULL',
        [req.user.company_id]
    );
    res.json({ success: true });
});

// POST /api/notifications/:id/read  (vendor, own company)
notificationsRouter.post('/:id/read', requireRole('vendor'), async (req, res) => {
    if (!/^\d+$/.test(req.params.id)) {
        throw new HttpError(400, 'error.invalidId');
    }
    const { rowCount } = await query(
        'UPDATE notifications SET read_at = coalesce(read_at, now()) WHERE id = $1 AND company_id = $2',
        [req.params.id, req.user.company_id]
    );
    if (!rowCount) {
        throw new HttpError(404, 'notifications.notFound');
    }
    res.json({ success: true });
});
