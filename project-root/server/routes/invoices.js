import express from 'express';
import { rateLimit } from 'express-rate-limit';
import { requestLanguage, translate } from '../lib/messages.js';
import { query, withTransaction } from '../db.js';
import { HttpError, requireLogin, requireRole } from '../lib/auth.js';
import { filePath, removeFolder, saveFile } from '../lib/storage.js';
import { FILE_KINDS, checkedFile, fileUpload } from '../lib/uploads.js';
import { BRANCHES } from '../lib/branches.js';

// Invoice flow:  vendor submits -> AP Verification approves / rejects (with a note and a
//                per-document checklist) -> for a rejected one the vendor sends a NEW invoice
//                ("Kirim Ulang") -> Treasury pays approved ones.
//
// Who may do what:
//   vendor        submit, resubmit, see their own company's invoices
//   verification  see every invoice, approve / reject submitted ones
//   treasury      see approved + paid invoices (with the vendor's bank accounts), pay approved ones
//   admin         see everything (monitoring only; decisions stay with AP and Treasury)
export const invoicesRouter = express.Router();
invoicesRouter.use(requireLogin);

export const STATUSES = ['submitted', 'rejected', 'approved', 'paid'];
export const PAYMENT_METHODS = ['RTGS/SKN', 'BI-FAST', 'Giro/Cek'];

// form field name -> invoice_documents.document_type
const SUBMIT_DOCUMENTS = {
    purchaseOrder: 'purchase_order',
    goodsReceipt: 'goods_receipt',
    supplierInvoice: 'supplier_invoice',
    deliveryNote: 'delivery_note',
    taxInvoice: 'tax_invoice',
    notesDocument: 'notes'
};
const REQUIRED_DOCUMENTS = ['purchaseOrder', 'goodsReceipt', 'supplierInvoice', 'deliveryNote', 'taxInvoice'];

// AP's checklist. These four must be marked (ticked or crossed) before any decision;
// "Sesuai" needs all four ticked, "Tidak Sesuai" needs at least one document crossed.
const CHECKED_DOCUMENTS = Object.values(SUBMIT_DOCUMENTS);
const MUST_CHECK_DOCUMENTS = ['purchase_order', 'goods_receipt', 'supplier_invoice', 'delivery_note'];

// { purchase_order: 'ok', delivery_note: 'bad', ... } -> only known types the invoice has, 'ok' / 'bad'.
function documentChecks(value, presentTypes) {
    if (value === undefined || value === null) {
        return {};
    }
    if (typeof value !== 'object' || Array.isArray(value)) {
        throw new HttpError(400, 'invoices.invalidChecks');
    }
    const checks = {};
    for (const [type, mark] of Object.entries(value)) {
        if (!CHECKED_DOCUMENTS.includes(type) || !['ok', 'bad'].includes(mark)) {
            throw new HttpError(400, 'invoices.invalidChecks');
        }
        if (presentTypes.includes(type)) {
            checks[type] = mark;
        }
    }
    return checks;
}

// Vendors may send PDF, PNG or JPEG (images are cleaned, see lib/uploads.js); Treasury's proof stays PDF.
const VENDOR_FILE_KINDS = ['pdf', 'png', 'jpeg'];
// Each vendor login may send at most 20 invoices (new or resubmitted) per hour. Stops a
// stolen or misused account from filling the upload storage (up to 30 MB per invoice).
const submissionLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 20,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    keyGenerator: (req) => `vendor:${req.user.id}`,
    handler: (req, res, _next, options) => {
        res.status(options.statusCode).json({
            success: false, message: translate(requestLanguage(req), 'invoices.tooManySubmissions')
        });
    }
});

const parseSubmitUpload = fileUpload(Object.keys(SUBMIT_DOCUMENTS));
const parsePaymentUpload = fileUpload(['paymentProof']);

function idParam(value) {
    if (!/^\d+$/.test(value)) {
        throw new HttpError(400, 'error.invalidId');
    }
    return value;
}

function text(body, field, { required = true, max = 200 } = {}) {
    const value = String(body?.[field] ?? '').trim();
    if (required && !value) {
        throw new HttpError(400, 'validation.missingField', { field });
    }
    if (value.length > max) {
        throw new HttpError(400, 'validation.fieldTooLong', { field });
    }
    return value || null;
}

// Vendor note: at most 255 words (and 2000 characters, so one huge "word" cannot slip past).
const NOTE_MAX_WORDS = 255;
function vendorNote(body) {
    const value = text(body, 'vendorNote', { required: false, max: 2000 });
    if (value && value.split(/\s+/).length > NOTE_MAX_WORDS) {
        throw new HttpError(400, 'validation.tooManyWords', { max: NOTE_MAX_WORDS });
    }
    return value;
}

// Rupiah amount: "48500000", "48,500,000", "48.500.000" or "48500000.50".
function amount(body) {
    let value = String(body?.amount ?? '').trim();
    if (/^\d{1,3}(,\d{3})+(\.\d{1,2})?$/.test(value)) {
        value = value.replaceAll(',', ''); // thousands separators as typed in the form: 48,500,000
    } else if (/^\d{1,3}(\.\d{3})+(,\d{1,2})?$/.test(value) || /^\d+,\d{1,2}$/.test(value)) {
        value = value.replaceAll('.', '').replace(',', '.'); // Indonesian style: 48.500.000,50
    }
    if (!/^\d{1,13}(\.\d{1,2})?$/.test(value) || Number(value) <= 0) {
        throw new HttpError(400, 'validation.invalidAmount');
    }
    return value;
}

// A branch from the list; allowAlso lets a resubmitted older invoice keep its
// original branch name even if it is not in the list.
function branch(body, allowAlso = null) {
    const value = text(body, 'branchName');
    if (!BRANCHES.includes(value) && value !== allowAlso) {
        throw new HttpError(400, 'validation.invalidBranch', { options: BRANCHES.join(', ') });
    }
    return value;
}

// "BCA" + 7 -> "BCA007" (grows to 4 digits after 999 instead of cutting off).
function invoiceSuffix(shortCode, number) {
    return `${shortCode}${String(number).padStart(3, '0')}`;
}

// Numbers the system gives a new invoice (see migrations/005_auto_po_invoice_numbers.sql).
function poNumber(year, number) {
    return `PO-${year}-${String(number).padStart(3, '0')}`;
}

function supplierInvoiceNumber(number) {
    return `INV-${String(number).padStart(5, '0')}`;
}

const JAKARTA_YEAR = "extract(year FROM now() AT TIME ZONE 'Asia/Jakarta')::int";

function formatRupiah(value) {
    return `Rp ${Number(value).toLocaleString('id-ID', { maximumFractionDigits: 2 })}`;
}

// The SQL condition limiting which invoices the current user may see.
function visibilityFilter(user, params) {
    if (user.role === 'vendor') {
        params.push(user.company_id);
        return `i.company_id = $${params.length}`;
    }
    if (user.role === 'treasury') {
        return `i.status IN ('approved', 'paid')`;
    }
    return 'TRUE'; // verification, admin
}

async function loadVisibleInvoice(user, id) {
    const params = [idParam(id)];
    const filter = visibilityFilter(user, params);
    const { rows: [invoice] } = await query(
        `SELECT i.*, i.id::text AS id, c.vendor_code, c.vendor_name, c.company_email,
                (SELECT n.invoice_code FROM invoices n WHERE n.resubmission_of = i.id) AS resubmitted_as,
                (SELECT p.invoice_code FROM invoices p WHERE p.id = i.resubmission_of) AS resubmission_of_code
           FROM invoices i JOIN companies c ON c.id = i.company_id
          WHERE i.id = $1 AND ${filter}`,
        params
    );
    if (!invoice) {
        throw new HttpError(404, 'invoices.notFound');
    }
    return invoice;
}

async function addEvent(client, invoiceId, actorId, action, note = null) {
    await client.query(
        'INSERT INTO invoice_events (invoice_id, actor_id, action, note) VALUES ($1, $2, $3, $4)',
        [invoiceId, actorId, action, note]
    );
}

async function notify(client, invoice, kind, subject, body) {
    await client.query(
        'INSERT INTO notifications (company_id, invoice_id, kind, subject, body) VALUES ($1, $2, $3, $4, $5)',
        [invoice.company_id, invoice.id, kind, subject, body]
    );
}

// storageKey is given without an extension; the file's real kind decides it (.pdf/.png/.jpg).
async function saveInvoiceDocument(client, invoiceId, documentType, file, storageKeyBase) {
    const storageKey = `${storageKeyBase}.${FILE_KINDS[file.kind].extension}`;
    await saveFile(storageKey, file.buffer);
    await client.query(
        `INSERT INTO invoice_documents (invoice_id, document_type, original_name, storage_key, size_bytes)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (invoice_id, document_type) DO UPDATE
            SET original_name = EXCLUDED.original_name, storage_key = EXCLUDED.storage_key,
                size_bytes = EXCLUDED.size_bytes, uploaded_at = now()`,
        [invoiceId, documentType, file.originalname.slice(0, 255), storageKey, file.size]
    );
}

// ---------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------

// GET /api/invoices?status=submitted   (status optional, or several: approved,paid; newest first)
invoicesRouter.get('/', async (req, res) => {
    const params = [];
    const conditions = [visibilityFilter(req.user, params)];

    if (req.query.status) {
        // One status, or several separated by commas (?status=approved,paid).
        const statuses = String(req.query.status).split(',');
        if (statuses.some((status) => !STATUSES.includes(status))) {
            throw new HttpError(400, 'error.invalidStatus', { options: STATUSES.join(', ') });
        }
        params.push(statuses);
        conditions.push(`i.status = ANY($${params.length})`);
    }

    const { rows } = await query(
        `SELECT i.id::text, i.invoice_code, i.branch_name, i.po_number, i.invoice_number,
                i.amount::text, i.status, i.revision, i.submitted_at, i.ap_reviewed_at, i.ap_note,
                i.paid_at, c.vendor_code, c.vendor_name,
                (SELECT n.invoice_code FROM invoices n WHERE n.resubmission_of = i.id) AS resubmitted_as,
                (SELECT count(*)::int FROM invoice_documents d
                  WHERE d.invoice_id = i.id AND d.document_type IN
                        ('purchase_order','goods_receipt','supplier_invoice','delivery_note','tax_invoice')
                ) AS required_documents
           FROM invoices i JOIN companies c ON c.id = i.company_id
          WHERE ${conditions.join(' AND ')}
          ORDER BY i.submitted_at DESC, i.id DESC
          LIMIT 500`,
        params
    );
    res.json(rows);
});

// GET /api/invoices/stats  (admin): counts and totals per status
// GET /api/invoices/branches  the branch dropdown's options
invoicesRouter.get('/branches', (_req, res) => {
    res.json(BRANCHES);
});

// GET /api/invoices/next-numbers  (vendor) the PO and invoice numbers the next submission
// will most likely get, to show in the form. The real ones are given when it is saved.
invoicesRouter.get('/next-numbers', requireRole('vendor'), async (req, res) => {
    const { rows: [next] } = await query(
        `SELECT ${JAKARTA_YEAR} AS year,
                COALESCE((SELECT last_number FROM po_counters WHERE year = ${JAKARTA_YEAR}), 0) + 1 AS po,
                (SELECT invoice_seq FROM companies WHERE id = $1) + 1 AS inv`,
        [req.user.company_id]
    );
    res.json({ poNumber: poNumber(next.year, next.po), invoiceNumber: supplierInvoiceNumber(next.inv) });
});

invoicesRouter.get('/stats', requireRole('admin'), async (_req, res) => {
    const { rows } = await query(
        `SELECT status, count(*)::int AS count, coalesce(sum(amount), 0)::text AS total
           FROM invoices GROUP BY status`
    );
    const stats = Object.fromEntries(STATUSES.map((status) => [status, { count: 0, total: '0' }]));
    for (const row of rows) {
        stats[row.status] = { count: row.count, total: row.total };
    }
    res.json(stats);
});

// GET /api/invoices/:id  full detail: documents, history, bank accounts (staff only)
invoicesRouter.get('/:id', async (req, res) => {
    const invoice = await loadVisibleInvoice(req.user, req.params.id);

    const [documents, events, banks] = await Promise.all([
        query(
            `SELECT document_type, original_name, size_bytes, uploaded_at
               FROM invoice_documents WHERE invoice_id = $1 ORDER BY id`,
            [invoice.id]
        ),
        query(
            `SELECT e.action, e.note, e.created_at, u.email AS actor_email, u.role AS actor_role
               FROM invoice_events e JOIN users u ON u.id = e.actor_id
              WHERE e.invoice_id = $1 ORDER BY e.created_at, e.id`,
            [invoice.id]
        ),
        req.user.role === 'vendor'
            ? { rows: [] }
            : query(
                `SELECT account_index, bank_name, account_number, account_holder
                   FROM bank_accounts WHERE company_id = $1 ORDER BY account_index`,
                [invoice.company_id]
            )
    ]);

    res.json({
        id: invoice.id,
        invoice_code: invoice.invoice_code,
        vendor_code: invoice.vendor_code,
        vendor_name: invoice.vendor_name,
        branch_name: invoice.branch_name,
        po_number: invoice.po_number,
        invoice_number: invoice.invoice_number,
        amount: invoice.amount,
        vendor_note: invoice.vendor_note,
        status: invoice.status,
        revision: invoice.revision,
        submitted_at: invoice.submitted_at,
        ap_reviewed_at: invoice.ap_reviewed_at,
        ap_note: invoice.ap_note,
        ap_checks: invoice.ap_checks ?? {},
        resubmitted_as: invoice.resubmitted_as,
        resubmission_of: invoice.resubmission_of_code,
        paid_at: invoice.paid_at,
        payment_method: invoice.payment_method,
        payment_reference: invoice.payment_reference,
        paid_to_account: invoice.paid_to_account,
        documents: documents.rows.map((doc) => ({
            ...doc,
            url: `/api/invoices/${invoice.id}/documents/${doc.document_type}`
        })),
        events: events.rows,
        bankAccounts: banks.rows
    });
});

// GET /api/invoices/:id/documents/:type  streams the file (PDF or image)
invoicesRouter.get('/:id/documents/:type', async (req, res) => {
    const invoice = await loadVisibleInvoice(req.user, req.params.id);
    const { rows: [doc] } = await query(
        'SELECT storage_key, original_name FROM invoice_documents WHERE invoice_id = $1 AND document_type = $2',
        [invoice.id, req.params.type]
    );
    if (!doc) {
        throw new HttpError(404, 'documents.notFound');
    }
    const kind = Object.values(FILE_KINDS).find((k) => doc.storage_key.endsWith(`.${k.extension}`)) ?? FILE_KINDS.pdf;
    res.set('Content-Type', kind.contentType);
    res.set('Content-Disposition', `inline; filename="${doc.original_name.replace(/[^\w.\- ]/g, '_')}"`);
    res.set('X-Content-Type-Options', 'nosniff');
    res.sendFile(filePath(doc.storage_key));
});

// ---------------------------------------------------------------------------
// Vendor: submit and resubmit (multipart/form-data)
// ---------------------------------------------------------------------------

// POST /api/invoices  fields: branchName, amount, vendorNote?  (PO and invoice numbers are generated)
//                     files:  purchaseOrder, goodsReceipt, supplierInvoice, deliveryNote, taxInvoice, notesDocument?
invoicesRouter.post('/', requireRole('vendor'), submissionLimiter, async (req, res) => {
    await parseSubmitUpload(req, res);
    const body = req.body ?? {};
    const fields = {
        branchName: branch(body),
        amount: amount(body),
        vendorNote: vendorNote(body)
    };

    const documents = [];
    for (const [field, documentType] of Object.entries(SUBMIT_DOCUMENTS)) {
        const file = checkedFile(req.files, field, VENDOR_FILE_KINDS);
        if (!file && REQUIRED_DOCUMENTS.includes(field)) {
            throw new HttpError(400, 'validation.missingDocument', { field });
        }
        if (file) {
            documents.push({ documentType, file });
        }
    }

    let folder = null;
    try {
        const invoice = await withTransaction(async (client) => {
            // Next number for this vendor. The row lock this UPDATE takes makes two
            // simultaneous submissions wait for each other, so numbers never repeat.
            const { rows: [vendor] } = await client.query(
                `UPDATE companies SET invoice_seq = invoice_seq + 1
                  WHERE id = $1 RETURNING short_code, invoice_seq`,
                [req.user.company_id]
            );
            // Next PO number for this year. The row lock makes simultaneous submissions take turns.
            const { rows: [po] } = await client.query(
                `INSERT INTO po_counters (year, last_number) VALUES (${JAKARTA_YEAR}, 1)
                 ON CONFLICT (year) DO UPDATE SET last_number = po_counters.last_number + 1
                 RETURNING year, last_number`
            );
            const { rows: [invoice] } = await client.query(
                `INSERT INTO invoices (company_id, submitted_by, branch_name, po_number, invoice_number, amount, vendor_note,
                                      invoice_code)
                 VALUES ($1, $2, $3, $4, $5, $6, $7,
                         to_char(now() AT TIME ZONE 'Asia/Jakarta', 'YYYY-MM-DD') || '-' || $8)
                 RETURNING id::text, invoice_code, status`,
                [req.user.company_id, req.user.id, fields.branchName, poNumber(po.year, po.last_number),
                    supplierInvoiceNumber(vendor.invoice_seq), fields.amount, fields.vendorNote,
                    invoiceSuffix(vendor.short_code, vendor.invoice_seq)]
            );
            folder = `invoices/${invoice.id}`;
            for (const { documentType, file } of documents) {
                await saveInvoiceDocument(client, invoice.id, documentType, file, `${folder}/r1-${documentType}`);
            }
            await addEvent(client, invoice.id, req.user.id, 'submitted', fields.vendorNote);
            return invoice;
        });
        res.status(201).json({ success: true, invoice });
    } catch (error) {
        if (folder) {
            await removeFolder(folder).catch(() => {});
        }
        throw error;
    }
});

// POST /api/invoices/:id/resubmit  (only a rejected invoice of your own company, once)
// The rejected invoice stays as it is. A NEW invoice is made from it: new invoice ID,
// revision + 1, today's submission date, same PO and supplier invoice numbers.
// Files AP ticked are carried over as they are; files AP crossed must be uploaded again
// (a crossed optional notes file is simply dropped unless a new one is sent); files AP
// did not check are carried over unless a new one is sent.
// Fields: branchName, amount, vendorNote (each defaults to the rejected invoice's value).
invoicesRouter.post('/:id/resubmit', requireRole('vendor'), submissionLimiter, async (req, res) => {
    await parseSubmitUpload(req, res);
    const body = req.body ?? {};
    const current = await loadVisibleInvoice(req.user, req.params.id);
    if (current.status !== 'rejected') {
        throw new HttpError(409, 'invoices.onlyRejectedResubmit');
    }
    if (current.resubmitted_as) {
        throw new HttpError(409, 'invoices.alreadyResubmitted', { code: current.resubmitted_as });
    }

    const fields = {
        branchName: body.branchName !== undefined ? branch(body, current.branch_name) : current.branch_name,
        amount: body.amount !== undefined ? amount(body) : current.amount,
        vendorNote: body.vendorNote !== undefined ? vendorNote(body) : current.vendor_note
    };
    const checks = current.ap_checks ?? {};
    const { rows: oldDocuments } = await query(
        `SELECT document_type, original_name, storage_key, size_bytes
           FROM invoice_documents WHERE invoice_id = $1 AND document_type <> 'payment_proof'`,
        [current.id]
    );
    const oldByType = new Map(oldDocuments.map((doc) => [doc.document_type, doc]));

    const uploads = [];   // new files to save
    const carried = [];   // old files reused as they are
    for (const [field, documentType] of Object.entries(SUBMIT_DOCUMENTS)) {
        const old = oldByType.get(documentType);
        const mark = checks[documentType];
        if (mark === 'ok' && old) {
            carried.push(old);   // accepted: kept, cannot be swapped
            continue;
        }
        const file = checkedFile(req.files, field, VENDOR_FILE_KINDS);
        if (file) {
            uploads.push({ documentType, file });
        } else if (old && mark !== 'bad') {
            carried.push(old);
        } else if (REQUIRED_DOCUMENTS.includes(field)) {
            throw new HttpError(400, 'validation.missingDocument', { field });
        }
    }

    let folder = null;
    try {
        const invoice = await withTransaction(async (client) => {
            // Lock the rejected invoice so two resubmissions cannot both get through.
            const { rows: [locked] } = await client.query(
                `SELECT id FROM invoices WHERE id = $1 AND status = 'rejected'
                    AND NOT EXISTS (SELECT 1 FROM invoices n WHERE n.resubmission_of = $1)
                  FOR UPDATE`,
                [current.id]
            );
            if (!locked) {
                throw new HttpError(409, 'invoices.changedConcurrently');
            }
            const { rows: [vendor] } = await client.query(
                `UPDATE companies SET invoice_seq = invoice_seq + 1
                  WHERE id = $1 RETURNING short_code, invoice_seq`,
                [req.user.company_id]
            );
            const { rows: [invoice] } = await client.query(
                `INSERT INTO invoices (company_id, submitted_by, branch_name, po_number, invoice_number, amount, vendor_note,
                                      revision, resubmission_of, invoice_code)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9,
                         to_char(now() AT TIME ZONE 'Asia/Jakarta', 'YYYY-MM-DD') || '-' || $10)
                 RETURNING id::text, invoice_code, status, revision`,
                [req.user.company_id, req.user.id, fields.branchName, current.po_number, current.invoice_number,
                    fields.amount, fields.vendorNote, current.revision + 1, current.id,
                    invoiceSuffix(vendor.short_code, vendor.invoice_seq)]
            );
            folder = `invoices/${invoice.id}`;
            // Carried-over files point at the same stored file; nothing is copied or deleted.
            for (const doc of carried) {
                await client.query(
                    `INSERT INTO invoice_documents (invoice_id, document_type, original_name, storage_key, size_bytes)
                     VALUES ($1, $2, $3, $4, $5)`,
                    [invoice.id, doc.document_type, doc.original_name, doc.storage_key, doc.size_bytes]
                );
            }
            for (const { documentType, file } of uploads) {
                await saveInvoiceDocument(client, invoice.id, documentType, file, `${folder}/r${invoice.revision}-${documentType}`);
            }
            await addEvent(client, invoice.id, req.user.id, 'resubmitted', fields.vendorNote);
            return invoice;
        });
        res.status(201).json({
            success: true,
            invoice,
            keptDocuments: carried.map((doc) => doc.document_type),
            newDocuments: uploads.map((u) => u.documentType)
        });
    } catch (error) {
        if (folder) {
            await removeFolder(folder).catch(() => {});
        }
        throw error;
    }
});

// ---------------------------------------------------------------------------
// AP Verification: approve ("Sesuai") or reject ("Tidak Sesuai")
// ---------------------------------------------------------------------------

// POST /api/invoices/:id/verify  { decision: 'approve' | 'reject', note, checks: { doc_type: 'ok' | 'bad' } }
invoicesRouter.post('/:id/verify', requireRole('verification'), async (req, res) => {
    const decision = String(req.body?.decision ?? '');
    const note = String(req.body?.note ?? '').trim().slice(0, 1000) || null;

    if (!['approve', 'reject'].includes(decision)) {
        throw new HttpError(400, 'invoices.invalidDecision');
    }
    if (decision === 'reject' && !note) {
        throw new HttpError(400, 'invoices.rejectNoteRequired');
    }
    const status = decision === 'approve' ? 'approved' : 'rejected';

    // The checklist rules, checked here too so they cannot be skipped.
    const { rows: present } = await query(
        'SELECT document_type FROM invoice_documents WHERE invoice_id = $1',
        [idParam(req.params.id)]
    );
    const presentTypes = present.map((row) => row.document_type);
    const checks = documentChecks(req.body?.checks, presentTypes);
    const mustCheck = MUST_CHECK_DOCUMENTS.filter((type) => presentTypes.includes(type));
    if (mustCheck.some((type) => !checks[type])) {
        throw new HttpError(400, 'invoices.checksIncomplete');
    }
    if (decision === 'approve' && mustCheck.some((type) => checks[type] !== 'ok')) {
        throw new HttpError(400, 'invoices.approveNeedsTicks');
    }
    if (decision === 'reject' && !Object.values(checks).includes('bad')) {
        throw new HttpError(400, 'invoices.rejectNeedsCross');
    }

    const invoice = await withTransaction(async (client) => {
        // Only a submitted invoice can be decided, so two reviewers cannot overwrite each other.
        const { rows: [invoice] } = await client.query(
            `UPDATE invoices
                SET status = $2, ap_reviewed_by = $3, ap_reviewed_at = now(), ap_note = $4, ap_checks = $5
              WHERE id = $1 AND status = 'submitted'
          RETURNING id, id::text AS id_text, invoice_code, company_id, po_number, amount, status, ap_note`,
            [idParam(req.params.id), status, req.user.id, note, JSON.stringify(checks)]
        );
        if (!invoice) {
            throw new HttpError(409, 'invoices.notAwaitingVerification');
        }

        await addEvent(client, invoice.id, req.user.id, status, note);
        if (status === 'approved') {
            await notify(client, invoice, 'invoice_approved',
                `[SESUAI] Tagihan ${invoice.invoice_code} / PO ${invoice.po_number} terverifikasi`,
                `Tagihan ${invoice.invoice_code} (PO ${invoice.po_number}) sebesar ${formatRupiah(invoice.amount)} `
                + 'telah dinyatakan SESUAI oleh tim Accounts Payable dan diteruskan ke Treasury untuk pembayaran.'
                + (note ? `\n\nCatatan AP: ${note}` : ''));
        } else {
            await notify(client, invoice, 'invoice_rejected',
                `[TIDAK SESUAI] Tagihan ${invoice.invoice_code} / PO ${invoice.po_number} perlu revisi`,
                `Tagihan ${invoice.invoice_code} (PO ${invoice.po_number}) dinyatakan TIDAK SESUAI.\n\n`
                + `Catatan revisi dari AP: ${note}\n\nBuka tagihan ini di portal untuk melihat dokumen mana yang `
                + 'ditolak, lalu tekan "Kirim Ulang" untuk membuat tagihan baru.');
        }
        return invoice;
    });

    res.json({ success: true, invoice: { id: invoice.id_text, invoice_code: invoice.invoice_code, status: invoice.status } });
});

// ---------------------------------------------------------------------------
// Treasury: pay an approved invoice
// ---------------------------------------------------------------------------

// POST /api/invoices/:id/pay  (multipart) paymentMethod, paymentReference, paidToAccount (1|2), paymentProof? (PDF)
invoicesRouter.post('/:id/pay', requireRole('treasury'), async (req, res) => {
    await parsePaymentUpload(req, res);
    const body = req.body ?? {};
    const paymentMethod = String(body.paymentMethod ?? '');
    const paymentReference = text(body, 'paymentReference', { max: 100 });
    const paidToAccount = Number(body.paidToAccount);
    const proof = checkedFile(req.files, 'paymentProof', ['pdf']);

    if (!PAYMENT_METHODS.includes(paymentMethod)) {
        throw new HttpError(400, 'invoices.invalidPaymentMethod', { options: PAYMENT_METHODS.join(', ') });
    }
    if (![1, 2].includes(paidToAccount)) {
        throw new HttpError(400, 'invoices.invalidAccount');
    }

    const invoice = await withTransaction(async (client) => {
        const { rows: [invoice] } = await client.query(
            `UPDATE invoices
                SET status = 'paid', paid_by = $2, paid_at = now(),
                    payment_method = $3, payment_reference = $4, paid_to_account = $5
              WHERE id = $1 AND status = 'approved'
          RETURNING id, id::text AS id_text, invoice_code, company_id, po_number, amount, status`,
            [idParam(req.params.id), req.user.id, paymentMethod, paymentReference, paidToAccount]
        );
        if (!invoice) {
            throw new HttpError(409, 'invoices.notReadyForPayment');
        }

        const { rows: [bank] } = await client.query(
            'SELECT bank_name, account_number, account_holder FROM bank_accounts WHERE company_id = $1 AND account_index = $2',
            [invoice.company_id, paidToAccount]
        );
        if (proof) {
            await saveInvoiceDocument(client, invoice.id, 'payment_proof', proof, `invoices/${invoice.id}/payment_proof`);
        }
        await addEvent(client, invoice.id, req.user.id, 'paid', `${paymentMethod} - ref ${paymentReference}`);
        await notify(client, invoice, 'invoice_paid',
            `[LUNAS] Pembayaran tagihan ${invoice.invoice_code} / PO ${invoice.po_number}`,
            `Pembayaran tagihan ${invoice.invoice_code} (PO ${invoice.po_number}) sebesar ${formatRupiah(invoice.amount)} `
            + `telah BERHASIL DITRANSFER.\n\nMetode: ${paymentMethod}\nNo. Referensi Bank: ${paymentReference}\n`
            + (bank ? `Rekening tujuan: ${bank.bank_name} ${bank.account_number} a.n. ${bank.account_holder}\n` : '')
            + (proof ? '\nBukti transfer terlampir di detail tagihan.' : ''));
        return invoice;
    });

    res.json({ success: true, invoice: { id: invoice.id_text, invoice_code: invoice.invoice_code, status: invoice.status } });
});

