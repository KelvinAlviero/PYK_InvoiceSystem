import express from 'express';
import multer from 'multer';
import { rateLimit } from 'express-rate-limit';
import { query, withTransaction } from '../db.js';
import { HttpError, loginBlockReason, publicUser, requireLogin } from '../lib/auth.js';
import { burnPasswordCheck, hashPassword, MIN_PASSWORD_LENGTH, verifyPassword } from '../lib/passwords.js';
import { createSession, destroySession } from '../lib/sessions.js';
import { requestLanguage, translate } from '../lib/messages.js';

export const authRouter = express.Router();

// Rate-limit responses, in the language the browser asked for.
function limitReached(key) {
    return (req, res, _next, options) => {
        res.status(options.statusCode).json({ success: false, message: translate(requestLanguage(req), key) });
    };
}

const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    skipSuccessfulRequests: true,
    handler: limitReached('auth.tooManyLogins')
});

// Also count failed logins per email address, whatever IP they come from, so someone
// spreading guesses over many IPs still gets at most 5 tries per account per 15 minutes.
// (A correct password is not counted, so the real owner is only locked out while an
// attack is actually going on, and only for 15 minutes.)
const loginAccountLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 5,
    standardHeaders: false,
    legacyHeaders: false,
    skipSuccessfulRequests: true,
    keyGenerator: (req) => `account:${String(req.body?.email ?? '').trim().toLowerCase()}`,
    handler: limitReached('auth.tooManyLogins')
});

const registerLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 10,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler: limitReached('auth.tooManyRegistrations')
});

// ---------------------------------------------------------------------------
// Login / logout / who am I
// ---------------------------------------------------------------------------

authRouter.post('/login', loginLimiter, loginAccountLimiter, async (req, res) => {
    const email = String(req.body?.email ?? '').trim();
    const password = String(req.body?.password ?? '');

    if (!email || !password) {
        throw new HttpError(400, 'auth.emailPasswordRequired');
    }

    const { rows } = await query(
        `SELECT u.id, u.email, u.role, u.company_id, u.is_active, u.password_hash,
                c.vendor_code, c.short_code, c.vendor_name, c.status AS company_status
           FROM users u
           LEFT JOIN companies c ON c.id = u.company_id
          WHERE lower(u.email) = lower($1)`,
        [email]
    );
    const user = rows[0];

    if (!user) {
        await burnPasswordCheck(password);
        throw new HttpError(401, 'auth.invalidCredentials');
    }
    if (!(await verifyPassword(password, user.password_hash))) {
        throw new HttpError(401, 'auth.invalidCredentials');
    }

    // Only tell someone their account is pending/rejected/disabled once they have
    // proven they own it with the right password.
    const blockReason = loginBlockReason(user);
    if (blockReason) {
        throw new HttpError(403, blockReason);
    }

    await createSession(res, user.id, { remember: req.body?.remember === true });
    res.json({ success: true, user: publicUser(user) });
});

authRouter.post('/logout', async (req, res) => {
    await destroySession(req, res);
    res.json({ success: true });
});

authRouter.get('/me', requireLogin, (req, res) => {
    res.json({ success: true, user: publicUser(req.user) });
});

// ---------------------------------------------------------------------------
// Vendor registration (JSON or form fields). Two short steps in the form:
//   1. company name (Nama PT), login email + password, PIC name + number
//   2. two bank accounts
// The other company columns (address, NPWP, owner, documents...) are left empty.
// Creates a company in 'pending' status; the vendor cannot log in until
// Verification approves it.
// ---------------------------------------------------------------------------

const BANKS = ['BCA', 'BRI', 'BNI', 'Mandiri'];

const TEXT_FIELDS = [
    'email', 'password', 'vendorName', 'picName', 'picContact',
    'bankOneName', 'bankOneNumber', 'bankOneOwner',
    'bankTwoName', 'bankTwoNumber', 'bankTwoOwner'
];

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// The form still posts multipart/form-data; no files are accepted any more.
const parseForm = multer({ limits: { files: 0, fields: 30, fieldSize: 10 * 1024 } }).none();

function parseUpload(req, res) {
    return new Promise((resolve, reject) => {
        parseForm(req, res, (error) => {
            if (!error) {
                return resolve();
            }
            if (error instanceof multer.MulterError) {
                return reject(new HttpError(400, 'validation.uploadRejected', { reason: error.message }));
            }
            reject(error);
        });
    });
}

function validateRegistration(body) {
    const data = {};
    for (const field of TEXT_FIELDS) {
        const value = String(body[field] ?? '').trim();
        if (!value) {
            throw new HttpError(400, 'validation.missingField', { field });
        }
        if (value.length > 300) {
            throw new HttpError(400, 'validation.fieldTooLong', { field });
        }
        data[field] = value;
    }
    data.password = String(body.password); // do not trim passwords

    if (!EMAIL_PATTERN.test(data.email)) {
        throw new HttpError(400, 'validation.invalidEmail');
    }
    if (data.password.length < MIN_PASSWORD_LENGTH) {
        throw new HttpError(400, 'validation.passwordTooShort', { min: MIN_PASSWORD_LENGTH });
    }
    if (!BANKS.includes(data.bankOneName) || !BANKS.includes(data.bankTwoName)) {
        throw new HttpError(400, 'validation.invalidBank');
    }
    return data;
}

authRouter.post('/register', registerLimiter, async (req, res) => {
    if (req.is('multipart/form-data')) {
        await parseUpload(req, res);
    }
    const data = validateRegistration(req.body ?? {});
    const passwordHash = await hashPassword(data.password);

    try {
        const company = await withTransaction(async (client) => {
            // The login email doubles as the company email (notifications show it).
            const { rows: [company] } = await client.query(
                `INSERT INTO companies (vendor_name, company_email, sales_person, sales_contact)
                 VALUES ($1, $2, $3, $4)
                 RETURNING id, vendor_code`,
                [data.vendorName, data.email, data.picName, data.picContact]
            );

            await client.query(
                `INSERT INTO users (email, password_hash, role, company_id)
                 VALUES ($1, $2, 'vendor', $3)`,
                [data.email, passwordHash, company.id]
            );

            await client.query(
                `INSERT INTO bank_accounts (company_id, account_index, bank_name, account_number, account_holder)
                 VALUES ($1, 1, $2, $3, $4), ($1, 2, $5, $6, $7)`,
                [
                    company.id,
                    data.bankOneName, data.bankOneNumber, data.bankOneOwner,
                    data.bankTwoName, data.bankTwoNumber, data.bankTwoOwner
                ]
            );

            return company;
        });

        res.status(201).json({
            success: true,
            vendorCode: company.vendor_code,
            message: translate(requestLanguage(req), 'auth.registered')
        });
    } catch (error) {
        if (error.code === '23505' && error.constraint === 'users_email_unique') {
            throw new HttpError(409, 'auth.emailTaken');
        }
        throw error;
    }
});
