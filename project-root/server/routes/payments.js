import express from 'express';
import { query, withTransaction } from '../db.js';
import { HttpError, requireLogin, requireRole } from '../lib/auth.js';
import { filePath, saveFile } from '../lib/storage.js';
import { checkedFile, fileUpload } from '../lib/uploads.js';
import { PAYMENT_METHODS, addEvent, formatRupiah, idParam, notify, text } from './invoices.js';

// Treasury payments. One payment = one transfer covering several approved invoices of
// the SAME vendor and the SAME branch (see migrations/007_payments.sql).
//
//   GET  /api/payments/for-invoice/:invoiceId  everything the payment window needs
//   POST /api/payments/draft                   save as draft ("Simpan draf")
//   POST /api/payments/pay                     pay and notify the vendor ("Bayar dan Kirim")
//   GET  /api/payments/:id/proof               the proof PDF saved with a draft
//
// draft and pay are multipart: paymentId?, invoiceIds (JSON array), paidToAccount,
// paymentMethod, paymentReference, paymentProof? (PDF, max 5 MB).
export const paymentsRouter = express.Router();
paymentsRouter.use(requireLogin, requireRole('treasury'));

const parsePaymentUpload = fileUpload(['paymentProof']);
const MAX_INVOICES = 50;

// "[12, 15]" / "12,15" / ['12'] -> ['12', '15'] (no repeats).
function invoiceIdList(value) {
    let list = value;
    if (typeof list === 'string') {
        try {
            list = JSON.parse(list);
        } catch {
            list = list.split(',');
        }
    }
    if (!Array.isArray(list)) {
        throw new HttpError(400, 'payments.invalidInvoices');
    }
    const ids = [...new Set(list.map((id) => String(id).trim()).filter(Boolean))];
    if (ids.length > MAX_INVOICES || ids.some((id) => !/^\d+$/.test(id))) {
        throw new HttpError(400, 'payments.invalidInvoices');
    }
    return ids;
}

function optionalAccount(value) {
    if (value === undefined || value === null || value === '') return null;
    const account = Number(value);
    if (![1, 2].includes(account)) {
        throw new HttpError(400, 'invoices.invalidAccount');
    }
    return account;
}

function optionalMethod(value) {
    if (value === undefined || value === null || value === '') return null;
    if (!PAYMENT_METHODS.includes(String(value))) {
        throw new HttpError(400, 'invoices.invalidPaymentMethod', { options: PAYMENT_METHODS.join(', ') });
    }
    return String(value);
}

// Locks the invoices and checks they can go in this payment: approved, not in another
// payment, and all from one vendor and one branch. Returns them in id order.
async function lockInvoices(client, ids, paymentId) {
    const { rows } = await client.query(
        `SELECT id, invoice_code, company_id, branch_name, status, payment_id::text AS payment_id,
                po_number, amount
           FROM invoices WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE`,
        [ids]
    );
    if (rows.length !== ids.length) {
        throw new HttpError(404, 'invoices.notFound');
    }
    for (const invoice of rows) {
        if (invoice.status !== 'approved') {
            throw new HttpError(409, 'payments.notPayable', { code: invoice.invoice_code });
        }
        if (invoice.payment_id && invoice.payment_id !== paymentId) {
            throw new HttpError(409, 'payments.inOtherPayment', { code: invoice.invoice_code });
        }
        if (invoice.company_id !== rows[0].company_id || invoice.branch_name !== rows[0].branch_name) {
            throw new HttpError(400, 'payments.mixedInvoices');
        }
    }
    return rows;
}

async function lockDraft(client, paymentId) {
    const { rows: [payment] } = await client.query(
        'SELECT *, id::text AS id FROM payments WHERE id = $1 FOR UPDATE',
        [idParam(paymentId)]
    );
    if (!payment) {
        throw new HttpError(404, 'payments.notFound');
    }
    if (payment.status !== 'draft') {
        throw new HttpError(409, 'payments.alreadyPaid');
    }
    return payment;
}

// Saves the fields of a draft (creating it when needed), attaches the invoices and
// lets go of any invoice that was taken out. Returns the payment id.
async function saveDraft(client, { paymentId, invoices, fields, proof, userId }) {
    let id = paymentId;
    if (!id) {
        const { rows: [created] } = await client.query(
            `INSERT INTO payments (company_id, branch_name, created_by) VALUES ($1, $2, $3) RETURNING id::text AS id`,
            [invoices[0].company_id, invoices[0].branch_name, userId]
        );
        id = created.id;
    }
    await client.query(
        `UPDATE payments
            SET company_id = $2, branch_name = $3, paid_to_account = $4, payment_method = $5,
                payment_reference = $6, updated_at = now()
          WHERE id = $1`,
        [id, invoices[0].company_id, invoices[0].branch_name, fields.account, fields.method, fields.reference]
    );
    if (proof) {
        const proofKey = `payments/${id}/proof.pdf`;
        await saveFile(proofKey, proof.buffer);
        await client.query(
            'UPDATE payments SET proof_name = $2, proof_key = $3, proof_size = $4 WHERE id = $1',
            [id, proof.originalname.slice(0, 255), proofKey, proof.size]
        );
    }
    const ids = invoices.map((invoice) => invoice.id);
    await client.query(
        'UPDATE invoices SET payment_id = NULL WHERE payment_id = $1 AND NOT (id = ANY($2::bigint[]))',
        [id, ids]
    );
    await client.query('UPDATE invoices SET payment_id = $1 WHERE id = ANY($2::bigint[])', [id, ids]);
    return id;
}

// GET /api/payments/for-invoice/:invoiceId
// The invoice, its vendor's bank accounts, the draft it is in (if any), and every
// invoice that may join the payment: approved, same vendor and branch, not in another payment.
paymentsRouter.get('/for-invoice/:invoiceId', async (req, res) => {
    const { rows: [invoice] } = await query(
        `SELECT i.id::text AS id, i.invoice_code, i.company_id, i.branch_name, i.status, i.payment_id::text AS payment_id,
                c.vendor_name
           FROM invoices i JOIN companies c ON c.id = i.company_id
          WHERE i.id = $1`,
        [idParam(req.params.invoiceId)]
    );
    if (!invoice || invoice.status !== 'approved') {
        throw new HttpError(404, 'payments.notPayable', { code: invoice?.invoice_code ?? '' });
    }

    const [draftResult, candidates, banks] = await Promise.all([
        invoice.payment_id
            ? query(
                `SELECT id::text AS id, paid_to_account, payment_method, payment_reference, proof_name, updated_at
                   FROM payments WHERE id = $1 AND status = 'draft'`,
                [invoice.payment_id]
            )
            : { rows: [] },
        query(
            `SELECT id::text AS id, invoice_code, po_number, amount::text, status, ap_reviewed_at,
                    payment_id::text AS payment_id
               FROM invoices
              WHERE company_id = $1 AND branch_name = $2 AND status = 'approved'
                AND (payment_id IS NULL OR payment_id = $3)
              ORDER BY ap_reviewed_at, id`,
            [invoice.company_id, invoice.branch_name, invoice.payment_id]
        ),
        query(
            `SELECT account_index, bank_name, account_number, account_holder
               FROM bank_accounts WHERE company_id = $1 ORDER BY account_index`,
            [invoice.company_id]
        )
    ]);
    const draft = draftResult.rows[0] ?? null;

    res.json({
        invoice: { id: invoice.id, invoice_code: invoice.invoice_code },
        vendorName: invoice.vendor_name,
        branchName: invoice.branch_name,
        bankAccounts: banks.rows,
        draft: draft && {
            ...draft,
            proofUrl: draft.proof_name ? `/api/payments/${draft.id}/proof` : null,
            invoiceIds: candidates.rows.filter((row) => row.payment_id === draft.id).map((row) => row.id)
        },
        candidates: candidates.rows.map(({ payment_id: _paymentId, ...row }) => row)
    });
});

// POST /api/payments/draft  Save as draft. Sending no invoices deletes the draft.
paymentsRouter.post('/draft', async (req, res) => {
    await parsePaymentUpload(req, res);
    const body = req.body ?? {};
    const paymentId = body.paymentId ? idParam(String(body.paymentId)) : null;
    const ids = invoiceIdList(body.invoiceIds ?? []);
    const fields = {
        account: optionalAccount(body.paidToAccount),
        method: optionalMethod(body.paymentMethod),
        reference: text(body, 'paymentReference', { required: false, max: 100 })
    };
    const proof = checkedFile(req.files, 'paymentProof', ['pdf']);

    const result = await withTransaction(async (client) => {
        if (paymentId) {
            await lockDraft(client, paymentId);
        }
        if (!ids.length) {
            if (!paymentId) {
                throw new HttpError(400, 'payments.noInvoices');
            }
            await client.query('DELETE FROM payments WHERE id = $1', [paymentId]);
            return { deleted: true };
        }
        const invoices = await lockInvoices(client, ids, paymentId);
        const id = await saveDraft(client, { paymentId, invoices, fields, proof, userId: req.user.id });
        return { paymentId: id };
    });
    res.json({ success: true, ...result });
});

// POST /api/payments/pay  Pay every invoice in the list with one transfer, mark them
// Lunas and tell the vendor (one inbox message per invoice, with the proof attached).
paymentsRouter.post('/pay', async (req, res) => {
    await parsePaymentUpload(req, res);
    const body = req.body ?? {};
    const paymentId = body.paymentId ? idParam(String(body.paymentId)) : null;
    const ids = invoiceIdList(body.invoiceIds ?? []);
    if (!ids.length) {
        throw new HttpError(400, 'payments.noInvoices');
    }
    const fields = {
        account: optionalAccount(body.paidToAccount),
        method: optionalMethod(body.paymentMethod),
        reference: text(body, 'paymentReference', { max: 100 })
    };
    if (!fields.account) throw new HttpError(400, 'invoices.invalidAccount');
    if (!fields.method) {
        throw new HttpError(400, 'invoices.invalidPaymentMethod', { options: PAYMENT_METHODS.join(', ') });
    }
    const proof = checkedFile(req.files, 'paymentProof', ['pdf']);

    const paid = await withTransaction(async (client) => {
        const draft = paymentId ? await lockDraft(client, paymentId) : null;
        if (!proof && !draft?.proof_key) {
            throw new HttpError(400, 'payments.proofRequired');
        }
        const invoices = await lockInvoices(client, ids, paymentId);
        const { rows: [bank] } = await client.query(
            `SELECT bank_name, account_number, account_holder
               FROM bank_accounts WHERE company_id = $1 AND account_index = $2`,
            [invoices[0].company_id, fields.account]
        );
        if (!bank) {
            throw new HttpError(400, 'invoices.invalidAccount');
        }

        const id = await saveDraft(client, { paymentId, invoices, fields, proof, userId: req.user.id });
        const { rows: [payment] } = await client.query(
            `UPDATE payments SET status = 'paid', paid_by = $2, paid_at = now(), updated_at = now()
              WHERE id = $1 RETURNING proof_name, proof_key, proof_size`,
            [id, req.user.id]
        );
        await client.query(
            `UPDATE invoices
                SET status = 'paid', paid_by = $2, paid_at = now(),
                    payment_method = $3, payment_reference = $4, paid_to_account = $5
              WHERE id = ANY($1::bigint[])`,
            [ids, req.user.id, fields.method, fields.reference, fields.account]
        );

        const total = invoices.reduce((sum, invoice) => sum + Number(invoice.amount), 0);
        const together = invoices.length > 1
            ? `\nDibayar bersama ${invoices.length - 1} tagihan lain dalam satu transfer senilai ${formatRupiah(total)}.\n`
            : '';
        for (const invoice of invoices) {
            // The same proof file is attached to every invoice in the payment.
            await client.query(
                `INSERT INTO invoice_documents (invoice_id, document_type, original_name, storage_key, size_bytes)
                 VALUES ($1, 'payment_proof', $2, $3, $4)
                 ON CONFLICT (invoice_id, document_type) DO UPDATE
                    SET original_name = EXCLUDED.original_name, storage_key = EXCLUDED.storage_key,
                        size_bytes = EXCLUDED.size_bytes, uploaded_at = now()`,
                [invoice.id, payment.proof_name, payment.proof_key, payment.proof_size]
            );
            await addEvent(client, invoice.id, req.user.id, 'paid', `${fields.method} - ref ${fields.reference}`);
            await notify(client, invoice, 'invoice_paid',
                `[LUNAS] Pembayaran tagihan ${invoice.invoice_code} / PO ${invoice.po_number}`,
                `Pembayaran tagihan ${invoice.invoice_code} (PO ${invoice.po_number}) sebesar ${formatRupiah(invoice.amount)} `
                + `telah BERHASIL DITRANSFER.\n\nMetode: ${fields.method}\nNo. Referensi Bank: ${fields.reference}\n`
                + `Rekening tujuan: ${bank.bank_name} ${bank.account_number} a.n. ${bank.account_holder}\n`
                + together
                + '\nBukti transfer terlampir di detail tagihan.');
        }
        return { paymentId: id, invoices: invoices.map((invoice) => invoice.invoice_code), total: String(total) };
    });
    res.json({ success: true, ...paid });
});

// GET /api/payments/:id/proof  the proof PDF attached to a payment
paymentsRouter.get('/:id/proof', async (req, res) => {
    const { rows: [payment] } = await query(
        'SELECT proof_name, proof_key FROM payments WHERE id = $1',
        [idParam(req.params.id)]
    );
    if (!payment?.proof_key) {
        throw new HttpError(404, 'documents.notFound');
    }
    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition', `inline; filename="${payment.proof_name.replace(/[^\w.\- ]/g, '_')}"`);
    res.sendFile(filePath(payment.proof_key));
});
