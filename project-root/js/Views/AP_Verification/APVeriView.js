import { apiRequest } from '../../authService.js';
import { t } from '../../i18n.js';
import {
    attachListControls, dateTime, escapeHtml, filterAndSortInvoices, renderInvoiceCard,
    renderListControls, rupiah
} from '../components/invoiceShared.js';

// AP Verification: the queue of submitted invoices (oldest first). AP checks the
// documents, then marks the invoice SESUAI (goes to Treasury) or TIDAK SESUAI
// (goes back to the vendor with a note).

let queue = [];      // every submitted invoice from the API
let archive = [];    // invoices AP accepted ("Sesuai"), shown with the "(Diterima)" option
let visible = [];    // the ones shown, after search + sort

// Documents AP checks, in order. The first four must be ticked before "Sesuai";
// Faktur Pajak and Catatan only give a reminder in the confirmation if they are not ticked.
const CHECK_DOCUMENTS = ['purchase_order', 'goods_receipt', 'supplier_invoice', 'delivery_note', 'tax_invoice', 'notes'];
const REQUIRED_DOCUMENTS = ['purchase_order', 'goods_receipt', 'supplier_invoice', 'delivery_note'];

// One row per document: white box (name + file, with a red "Buka" inside it), then a tick and an X.
// Ticking turns the white box light green, X turns it light red; pressing again clears it.
function renderDocumentChecks(documents, { checks = {}, readOnly = false } = {}) {
    const byType = new Map(documents.map((doc) => [doc.document_type, doc]));
    const rows = CHECK_DOCUMENTS.filter((type) => byType.has(type)).map((type) => {
        const doc = byType.get(type);
        const label = t(`doc.${type}`);
        return `
            <li class="ap-doc-row" data-doc-type="${type}" data-mark="${escapeHtml(checks[type] ?? '')}">
                <div class="ap-doc-file">
                    <div class="ap-doc-name">
                        <strong>${escapeHtml(label)}</strong>
                        <span>${escapeHtml(doc.original_name)}</span>
                    </div>
                    <a class="ap-doc-open" href="${escapeHtml(doc.url)}" target="_blank" rel="noopener"
                        aria-label="${escapeHtml(`${t('common.open')} ${label}`)}">${t('common.open')} ↗</a>
                </div>
                <button class="ap-doc-mark is-ok" type="button" data-mark="ok" aria-pressed="${checks[type] === 'ok'}" ${readOnly ? 'disabled' : ''}
                    aria-label="${escapeHtml(t('ap.markOk', { doc: label }))}">
                    <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="3"/></svg>
                </button>
                <button class="ap-doc-mark is-bad" type="button" data-mark="bad" aria-pressed="${checks[type] === 'bad'}" ${readOnly ? 'disabled' : ''}
                    aria-label="${escapeHtml(t('ap.markBad', { doc: label }))}">
                    <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24"><path d="M6.5 6.5l11 11M17.5 6.5l-11 11" fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="3"/></svg>
                </button>
            </li>
        `;
    });
    return `<ul class="ap-doc-list">${rows.join('')}</ul>`;
}

// Dark red bar above the details: invoice ID on the left, total on the right.
function renderDetailHeader(invoice) {
    return `
        <div class="ap-header-id">
            <strong>${escapeHtml(invoice.invoice_code)}</strong>
            ${invoice.revision > 1 ? `<span>${escapeHtml(t('common.revision', { n: invoice.revision }))}</span>` : ''}
        </div>
        <div class="ap-header-total">
            <span>${t('ap.total')}</span>
            <strong>${rupiah(invoice.amount)}</strong>
        </div>
    `;
}

function renderInfo(invoice) {
    const note = String(invoice.vendor_note ?? '').trim();
    return `
            <div class="ap-detail-info">
                <div class="ap-detail-numbers">
                    <div>
                        <span>${t('ap.poLabel')}</span>
                        <strong>${escapeHtml(invoice.po_number)}</strong>
                    </div>
                    <div>
                        <span>${t('ap.invoiceLabel')}</span>
                        <strong>${escapeHtml(invoice.invoice_number)}</strong>
                    </div>
                </div>
                <dl class="ap-detail-facts">
                    <div><dt>${t('ap.branchLabel')}:</dt><dd>${escapeHtml(invoice.branch_name)}</dd></div>
                    <div><dt>${t('ap.supplierLabel')}:</dt><dd>${escapeHtml(invoice.vendor_name)}</dd></div>
                    <div><dt>${t('ap.submittedLabel')}:</dt><dd>${escapeHtml(dateTime(invoice.submitted_at))}</dd></div>
                </dl>
                <div class="ap-detail-note">
                    <span id="ap-vendor-note-label">${t('ap.vendorNoteLabel')}:</span>
                    <div class="ap-note-box ${note ? '' : 'is-blank'}" role="region" tabindex="0"
                        aria-labelledby="ap-vendor-note-label">${note ? escapeHtml(note) : escapeHtml(t('ap.noteBlank'))}</div>
                </div>
            </div>
    `;
}

// An accepted invoice from the archive: same details, AP's saved ticks, no buttons.
function renderArchivedDetails(invoice) {
    return `
        <div class="treasury-payment-content">
            ${renderInfo(invoice)}
            <section class="transfer-form ap-archived">
                <h2>${t('ap.verifyTitle')}</h2>
                ${renderDocumentChecks(invoice.documents, { checks: invoice.ap_checks, readOnly: true })}
                <p class="ap-archived-line">${escapeHtml(t('ap.acceptedOn', { date: dateTime(invoice.ap_reviewed_at) }))}</p>
                ${invoice.ap_note ? `<p class="ap-archived-line">${escapeHtml(t('ap.apNote', { note: invoice.ap_note }))}</p>` : ''}
            </section>
        </div>
    `;
}

//Invoice detail + decision form
function renderInvoiceDetails(invoice) {
    return `
        <div class="treasury-payment-content">
            ${renderInfo(invoice)}

            <form class="transfer-form" id="verification-form" novalidate>
                <h2>${t('ap.verifyTitle')}</h2>
                ${renderDocumentChecks(invoice.documents)}

                <label class="transfer-field">
                    <span>${t('ap.noteLabel')}</span>
                    <textarea id="verification-note" name="note" maxlength="1000"
                        placeholder="${escapeHtml(t('ap.notePlaceholder'))}"></textarea>
                </label>

                <p class="transfer-feedback" id="verification-feedback" role="status" aria-live="polite"></p>

                <p class="ap-reject-hint">${t('ap.rejectHint')}</p>
                <div class="transfer-form-actions">
                    <button class="transfer-reject-button" type="button" data-decision="reject" disabled>
                        ${t('ap.reject')}
                    </button>
                    <button class="transfer-submit-button" type="button" data-decision="approve">
                        ${t('ap.approve')}
                    </button>
                </div>
            </form>

            <!-- Confirmation pop-up before the decision is saved. -->
            <div class="payment-confirmation-backdrop" id="verification-confirmation-modal" hidden>
                <section class="payment-confirmation-dialog" role="dialog" aria-modal="true" aria-labelledby="verification-confirmation-title" aria-describedby="verification-confirmation-message">
                    <div class="payment-confirmation-icon" aria-hidden="true">?</div>
                    <h2 id="verification-confirmation-title">${t('ap.confirmTitle')}</h2>
                    <p id="verification-confirmation-message"></p>
                    <p class="verification-warning" hidden></p>
                    <div class="payment-confirmation-actions">
                        <button class="payment-confirmation-cancel" type="button">${t('common.cancel')}</button>
                        <button class="payment-confirmation-accept" type="button">${t('ap.yesSave')}</button>
                    </div>
                </section>
            </div>
        </div>
    `;
}

//Verification
export function VerificationView() {
    const html = `
        <section class="invoice-layout" aria-label="${t('ap.ariaLabel')}">
            <section class="invoice-list-panel" aria-labelledby="verification-invoices-title">
                <header class="invoice-list-header">
                    <h1 id="verification-invoices-title">${t('ap.title')}</h1>
                    <span class="invoice-count">${t('common.invoiceCount', { count: '...' })}</span>
                </header>
                ${renderListControls({ extraOptions: [{ value: 'accepted', label: t('ap.acceptedOption') }] })}

                <div class="invoice-list" aria-label="${t('ap.listLabel')}">
                    <p class="invoice-list-empty">${t('common.loading')}</p>
                </div>
            </section>

            <section class="invoice-detail-panel" aria-label="${t('ap.detailLabel')}">
                <div class="invoice-detail-header" aria-hidden="true"></div>
                <div class="invoice-detail-body" aria-live="polite">
                    <p class="empty-detail-message">${t('ap.choose')}</p>
                </div>
            </section>
        </section>
    `;

    function attachDecisionListeners(detailBody, invoice, onDone) {
        const form = detailBody.querySelector('#verification-form');
        const note = form.querySelector('#verification-note');
        const feedback = form.querySelector('#verification-feedback');
        const decisionButtons = form.querySelectorAll('[data-decision]');
        const modal = detailBody.querySelector('#verification-confirmation-modal');
        const modalMessage = modal.querySelector('#verification-confirmation-message');
        const modalWarning = modal.querySelector('.verification-warning');
        const docRows = [...form.querySelectorAll('.ap-doc-row')];
        const marks = {};   // doc type -> 'ok' | 'bad' (missing = not checked yet)

        docRows.forEach((row) => {
            row.querySelectorAll('.ap-doc-mark').forEach((button) => {
                button.addEventListener('click', () => {
                    const type = row.dataset.docType;
                    marks[type] = marks[type] === button.dataset.mark ? undefined : button.dataset.mark;
                    row.dataset.mark = marks[type] ?? '';
                    row.classList.remove('needs-check');
                    row.querySelectorAll('.ap-doc-mark').forEach((other) => {
                        other.setAttribute('aria-pressed', String(other.dataset.mark === marks[type]));
                    });
                    updateRejectButton();
                });
            });
        });
        // "Tidak Sesuai" stays disabled until PO, GR, Invoice Supplier and Surat Jalan are each ✓ or ✗.
        const rejectButton = form.querySelector('[data-decision="reject"]');
        const rejectHint = form.querySelector('.ap-reject-hint');
        function updateRejectButton() {
            const ready = present(REQUIRED_DOCUMENTS).every((type) => marks[type]);
            rejectButton.disabled = !ready;
            rejectHint.hidden = ready;
        }
        const present = (types) => types.filter((type) => form.querySelector(`.ap-doc-row[data-doc-type="${type}"]`));
        const docNames = (types) => types.map((type) => t(`doc.${type}`)).join(', ');
        const highlight = (types) => docRows.forEach((row) => row.classList.toggle('needs-check', types.includes(row.dataset.docType)));
        const acceptButton = modal.querySelector('.payment-confirmation-accept');
        const cancelButton = modal.querySelector('.payment-confirmation-cancel');
        let pendingDecision = null;

        const showFeedback = (message, type = 'is-info') => {
            feedback.textContent = message;
            feedback.className = message ? `transfer-feedback ${type}` : 'transfer-feedback';
        };
        const closeConfirmation = () => {
            modal.hidden = true;
            pendingDecision = null;
        };

        decisionButtons.forEach((button) => {
            button.addEventListener('click', () => {
                const decision = button.dataset.decision;
                if (decision === 'reject' && !note.value.trim()) {
                    showFeedback(t('ap.noteRequired'), 'is-danger');
                    note.focus();
                    return;
                }
                let warning = '';
                if (decision === 'approve') {
                    // "Sesuai" only once PO, GR, Invoice Supplier and Surat Jalan are all ticked.
                    const required = present(REQUIRED_DOCUMENTS);
                    const unchecked = required.filter((type) => !marks[type]);
                    const wrong = required.filter((type) => marks[type] === 'bad');
                    if (unchecked.length || wrong.length) {
                        highlight([...unchecked, ...wrong]);
                        showFeedback(unchecked.length
                            ? t('ap.checkFirst', { docs: docNames(unchecked) })
                            : t('ap.markedWrong', { docs: docNames(wrong) }), 'is-danger');
                        return;
                    }
                    // Faktur Pajak / Catatan not ticked: still allowed, with a reminder.
                    const extras = present(['tax_invoice', 'notes']);
                    const notChecked = extras.filter((type) => !marks[type]);
                    const extraWrong = extras.filter((type) => marks[type] === 'bad');
                    warning = [
                        notChecked.length ? t('ap.notCheckedWarning', { docs: docNames(notChecked) }) : '',
                        extraWrong.length ? t('ap.wrongWarning', { docs: docNames(extraWrong) }) : ''
                    ].filter(Boolean).join(' ');
                }
                if (decision === 'reject' && !Object.values(marks).includes('bad')) {
                    // Everything checked is ✓: nothing to reject.
                    showFeedback(t('ap.rejectNeedsCross'), 'is-danger');
                    return;
                }
                highlight([]);
                showFeedback('');
                pendingDecision = decision;
                modalMessage.textContent = decision === 'approve'
                    ? t('ap.confirmApprove', { code: invoice.invoice_code })
                    : t('ap.confirmReject', { code: invoice.invoice_code });
                modalWarning.textContent = warning;
                modalWarning.hidden = !warning;
                modal.hidden = false;
                cancelButton.focus();
            });
        });

        acceptButton.addEventListener('click', async () => {
            const decision = pendingDecision;
            modal.hidden = true;
            decisionButtons.forEach((button) => { button.disabled = true; });
            try {
                await apiRequest(`/invoices/${encodeURIComponent(invoice.id)}/verify`, {
                    method: 'POST',
                    body: { decision, note: note.value.trim(), checks: { ...marks } }
                });
                onDone(decision === 'approve'
                    ? t('ap.approved', { code: invoice.invoice_code })
                    : t('ap.rejected', { code: invoice.invoice_code }));
            } catch (error) {
                showFeedback(error.message, 'is-danger');
                decisionButtons.forEach((button) => { button.disabled = false; });
                updateRejectButton();
            }
        });

        cancelButton.addEventListener('click', closeConfirmation);
        modal.addEventListener('click', (event) => {
            if (event.target === modal) closeConfirmation();
        });
        modal.addEventListener('keydown', (event) => {
            if (event.key === 'Escape') {
                event.preventDefault();
                closeConfirmation();
            }
        });
    }

    async function loadQueue(message = '') {
        const list = document.querySelector('.invoice-list');
        const count = document.querySelector('.invoice-count');
        const detailBody = document.querySelector('.invoice-detail-body');
        if (!list || !count || !detailBody) return;

        detailBody.classList.remove('has-payment-form');
        clearDetailHeader();
        detailBody.innerHTML = `<p class="empty-detail-message">${escapeHtml(message || t('ap.choose'))}</p>`;

        try {
            [queue, archive] = await Promise.all([
                apiRequest('/invoices?status=submitted'),
                apiRequest('/invoices?status=approved,paid')
            ]);
        } catch (error) {
            list.innerHTML = `<p class="invoice-list-empty">${escapeHtml(t('common.loadFailed', { error: error.message }))}</p>`;
            return;
        }
        renderQueue();
    }

    let getControls = () => ({});

    function clearDetailHeader() {
        const header = document.querySelector('.invoice-detail-header');
        if (!header) return;
        header.innerHTML = '';
        header.classList.remove('ap-detail-header');
        header.setAttribute('aria-hidden', 'true');
    }

    // Draw the list from `queue` using the current search text and sort order.
    function renderQueue() {
        const list = document.querySelector('.invoice-list');
        const count = document.querySelector('.invoice-count');
        const detailBody = document.querySelector('.invoice-detail-body');
        if (!list || !count || !detailBody) return;

        const controls = getControls();
        const showArchive = controls.sort === 'accepted';
        const title = document.querySelector('#verification-invoices-title');
        if (title) title.textContent = showArchive ? t('ap.acceptedTitle') : t('ap.title');
        // Archive: accepted invoices, earliest decision first.
        const source = showArchive ? archive : queue;
        visible = filterAndSortInvoices(source, showArchive
            ? { query: controls.query, sort: 'date-asc', dateField: 'ap_reviewed_at' }
            : { ...controls, dateField: 'submitted_at' });
        count.textContent = t('common.invoiceCount', { count: visible.length });
        list.innerHTML = visible.length
            ? visible.map((invoice, index) => renderInvoiceCard(
                invoice, index, showArchive
                    ? t('ap.acceptedBadge')
                    : invoice.revision > 1 ? t('common.revision', { n: invoice.revision }) : t('ap.new')
            )).join('')
            : `<p class="invoice-list-empty">${source.length ? t('list.noMatch') : showArchive ? t('ap.acceptedEmpty') : t('ap.empty')}</p>`;

        list.querySelectorAll('.invoice-card').forEach((invoiceCard) => {
            invoiceCard.addEventListener('click', async () => {
                const selected = visible[Number(invoiceCard.dataset.invoiceIndex)];
                if (!selected) return;

                list.querySelectorAll('.invoice-card').forEach((card) => {
                    card.classList.remove('is-selected');
                    card.setAttribute('aria-pressed', 'false');
                });
                invoiceCard.classList.add('is-selected');
                invoiceCard.setAttribute('aria-pressed', 'true');

                try {
                    const invoice = await apiRequest(`/invoices/${encodeURIComponent(selected.id)}`);
                    detailBody.classList.add('has-payment-form');
                    if (invoice.status === 'submitted') {
                        detailBody.innerHTML = renderInvoiceDetails(invoice);
                        attachDecisionListeners(detailBody, invoice, loadQueue);
                    } else {
                        detailBody.innerHTML = renderArchivedDetails(invoice);
                    }
                    const header = document.querySelector('.invoice-detail-header');
                    header.innerHTML = renderDetailHeader(invoice);
                    header.classList.add('ap-detail-header');
                    header.removeAttribute('aria-hidden');
                } catch (error) {
                    clearDetailHeader();
                    detailBody.innerHTML = `<p class="empty-detail-message">${escapeHtml(error.message)}</p>`;
                }
            });
        });
    }

    function attachListeners() {
        const panel = document.querySelector('.invoice-list-panel');
        // Switching between the queue and the archive clears the detail panel.
        let wasArchive = false;
        if (panel) getControls = attachListControls(panel, () => {
            const isArchive = getControls().sort === 'accepted';
            const switched = isArchive !== wasArchive;
            wasArchive = isArchive;
            const detailBody = document.querySelector('.invoice-detail-body');
            if (switched && detailBody?.classList.contains('has-payment-form')) {
                detailBody.classList.remove('has-payment-form');
                detailBody.innerHTML = `<p class="empty-detail-message">${escapeHtml(t('ap.choose'))}</p>`;
                clearDetailHeader();
            }
            renderQueue();
        });
        loadQueue();
    }

    return { html, attachListeners };
}
