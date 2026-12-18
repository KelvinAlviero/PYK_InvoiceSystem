import { apiRequest } from '../../authService.js';
import { t } from '../../i18n.js';
import {
    attachListControls, dateTime, escapeHtml, filterAndSortInvoices, renderInvoiceCard,
    renderListControls, rupiah
} from '../components/invoiceShared.js';

// Treasury: invoices AP marked SESUAI ("Siap Dibayar"), oldest first. Three boxes on top
// (Belum dibayar, Draf, Lunas) count and filter the list; Lunas is the archive of paid ones.
// With no box chosen the list shows everything still to pay (Belum dibayar + Draf). Treasury sees the
// invoice's details (not its documents) and opens the payment window from it. One
// payment can cover several invoices of the same supplier and branch; it can be saved
// as a draft ("Simpan draf") or paid at once ("Bayar dan Kirim").

// Values must match the API (PAYMENT_METHODS in server/routes/invoices.js).
const PAYMENT_METHODS = ['RTGS/SKN', 'BI-FAST', 'Virtual Account', 'Giro/Cek'];
const MAX_PROOF_BYTES = 5 * 1024 * 1024;

let treasuryInvoices = [];   // every approved and paid invoice from the API
let visible = [];             // the ones shown, after search + sort
let statusFilter = '';        // '' | 'unpaid' | 'draft' | 'paid' (the box that is pressed)
const STAT_BOXES = ['unpaid', 'draft', 'paid'];

// Dark red bar above the details: invoice ID on the left, total on the right
// (same look as AP Verification; the styles live in ap-verification.css).
function renderDetailHeader(invoice) {
    return `
        <div class="ap-header-id">
            <strong>${escapeHtml(invoice.invoice_code)}</strong>
            ${invoice.revision > 1 ? `<span>${escapeHtml(t('common.revision', { n: invoice.revision }))}</span>` : ''}
        </div>
        <div class="ap-header-total">
            <span>${t('tr.amount')}</span>
            <strong>${rupiah(invoice.amount)}</strong>
        </div>
    `;
}

// Each card's status: Lunas, Draf (in a payment draft) or Belum dibayar.
function cardStatus(invoice) {
    if (invoice.status === 'paid') return 'paid';
    return invoice.payment_id ? 'draft' : 'unpaid';
}

// A paid invoice from the archive: how it was paid and its proof, nothing to change.
function renderPaidDetails(invoice) {
    const bank = invoice.bankAccounts.find((account) => account.account_index === invoice.paid_to_account);
    const proof = invoice.documents.find((doc) => doc.document_type === 'payment_proof');
    return `
        <div class="treasury-payment-content">
            ${renderInfo(invoice)}
            <section class="transfer-form">
                <h2>${t('tr.paidTitle')}</h2>
                <dl class="tr-paid-facts">
                    <div><dt>${t('tr.paidOn')}:</dt><dd>${escapeHtml(dateTime(invoice.paid_at))}</dd></div>
                    <div><dt>${t('tr.method')}:</dt><dd>${escapeHtml(t(`tr.method.${invoice.payment_method}`))}</dd></div>
                    <div><dt>${t('tr.reference')}:</dt><dd>${escapeHtml(invoice.payment_reference)}</dd></div>
                    ${bank ? `<div><dt>${t('tr.account')}:</dt><dd>${escapeHtml(t('common.bankAccount', { bank: bank.bank_name, number: bank.account_number, holder: bank.account_holder }))}</dd></div>` : ''}
                </dl>
                ${proof ? `<a class="tr-proof-link" href="${escapeHtml(proof.url)}" target="_blank" rel="noopener">${t('tr.openProof')}</a>` : ''}
            </section>
        </div>
    `;
}

function renderInfo(invoice) {
    return `
            <div class="ap-detail-info">
                <div class="ap-detail-numbers">
                    <div><span>${t('ap.poLabel')}</span><strong>${escapeHtml(invoice.po_number)}</strong></div>
                    <div><span>${t('ap.invoiceLabel')}</span><strong>${escapeHtml(invoice.invoice_number)}</strong></div>
                </div>
                <dl class="ap-detail-facts">
                    <div><dt>${t('ap.branchLabel')}:</dt><dd>${escapeHtml(invoice.branch_name)}</dd></div>
                    <div><dt>${t('ap.supplierLabel')}:</dt><dd>${escapeHtml(invoice.vendor_name)}</dd></div>
                    <div><dt>${t('tr.approvedLabel')}:</dt><dd>${escapeHtml(dateTime(invoice.ap_reviewed_at))}</dd></div>
                </dl>
            </div>
    `;
}

function renderInvoiceDetails(invoice) {
    const inDraft = Boolean(invoice.payment_id);
    return `
        <div class="treasury-payment-content">
            ${renderInfo(invoice)}

            <section class="transfer-form tr-pay-box">
                <h2>${t('tr.paymentTitle')}</h2>
                <p>${escapeHtml(inDraft ? t('tr.inDraft') : t('tr.payHelp'))}</p>
                <button class="tr-open-payment" type="button">
                    ${escapeHtml(inDraft ? t('tr.continueDraft') : `+ ${t('tr.addPayment')}`)}
                </button>
            </section>
        </div>
    `;
}

// The payment window (left: transfer details, right: the invoices in this payment).
function renderPaymentModal() {
    return `
        <div class="pay-modal-backdrop" aria-hidden="true"></div>
        <section class="pay-modal" role="dialog" aria-modal="true" aria-labelledby="pay-modal-title" aria-hidden="true" inert>
            <header class="pay-modal-header">
                <h2 id="pay-modal-title">${t('tr.addPayment')}</h2>
                <button class="pay-modal-close" type="button" aria-label="${t('common.close')}">X</button>
            </header>
            <form class="pay-form" novalidate>
                <div class="pay-form-body">
                    <fieldset class="pay-details">
                        <legend>${t('tr.paymentDetails')}</legend>
                        <label>${t('ap.branchLabel')}
                            <input name="branch" type="text" readonly tabindex="-1">
                        </label>
                        <label>${t('tr.supplier')}
                            <input name="supplier" type="text" readonly tabindex="-1">
                        </label>
                        <label>${t('tr.account')}
                            <select name="paidToAccount"></select>
                        </label>
                        <label>${t('tr.method')}
                            <select name="paymentMethod">
                                ${PAYMENT_METHODS.map((value) => `<option value="${value}">${t(`tr.method.${value}`)}</option>`).join('')}
                            </select>
                        </label>
                        <label>${t('tr.reference')}
                            <input name="paymentReference" type="text" maxlength="100" autocomplete="off"
                                placeholder="${t('tr.referencePlaceholder')}">
                        </label>
                        <div class="pay-proof">
                            <span class="pay-proof-label">${t('tr.proof')}</span>
                            <div class="proof-file-card">
                                <span class="proof-file-type" aria-hidden="true">PDF</span>
                                <span class="proof-file-name">${t('tr.noFile')}</span>
                                <span class="proof-file-status">${t('tr.required')}</span>
                                <label class="proof-choose-button" for="pay-proof-file">${t('tr.chooseFile')}</label>
                                <input class="visually-hidden" id="pay-proof-file" name="paymentProof" type="file" accept="application/pdf,.pdf">
                            </div>
                            <a class="pay-saved-proof" target="_blank" rel="noopener" hidden></a>
                        </div>
                    </fieldset>

                    <fieldset class="pay-invoices">
                        <legend>${t('tr.documents')}</legend>
                        <div class="pay-add">
                            <button class="pay-add-button" type="button" aria-expanded="false" aria-controls="pay-add-menu">
                                + ${t('tr.addDocument')}
                            </button>
                            <div class="pay-add-menu" id="pay-add-menu" hidden></div>
                        </div>
                        <div class="pay-table-wrap">
                            <table class="pay-table">
                                <thead>
                                    <tr>
                                        <th scope="col">${t('tr.col.number')}</th>
                                        <th scope="col">${t('tr.col.id')}</th>
                                        <th scope="col">${t('tr.col.status')}</th>
                                        <th scope="col">${t('tr.col.amount')}</th>
                                        <th scope="col"><span class="visually-hidden">${t('tr.col.remove')}</span></th>
                                    </tr>
                                </thead>
                                <tbody></tbody>
                            </table>
                        </div>
                        <div class="pay-grand-total">
                            <span>${t('tr.grandTotal')}</span>
                            <strong>Rp 0</strong>
                        </div>
                    </fieldset>
                </div>
                <p class="pay-message" role="alert" hidden></p>
                <div class="pay-actions">
                    <button class="pay-draft" type="button">${t('tr.saveDraft')}</button>
                    <button class="pay-send" type="submit">${t('tr.pay')}</button>
                </div>
            </form>
        </section>

        <div class="payment-confirmation-backdrop" id="payment-confirmation-modal" hidden>
            <section class="payment-confirmation-dialog" role="dialog" aria-modal="true"
                aria-labelledby="payment-confirmation-title" aria-describedby="payment-confirmation-message">
                <div class="payment-confirmation-icon" aria-hidden="true">?</div>
                <h2 id="payment-confirmation-title">${t('tr.confirmTitle')}</h2>
                <p id="payment-confirmation-message"></p>
                <div class="payment-confirmation-actions">
                    <button class="payment-confirmation-cancel" type="button">${t('common.cancel')}</button>
                    <button class="payment-confirmation-accept" type="button">${t('tr.yesSend')}</button>
                </div>
            </section>
        </div>
    `;
}

const TRASH_ICON = `<svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2"/></svg>`;

export function TreasuryView() {
    const html = `
        <section class="invoice-layout tr-layout" aria-label="${t('tr.ariaLabel')}">
            <div class="tr-stats vendor-stats" role="group" aria-label="${t('tr.statsLabel')}"></div>
            <section class="invoice-list-panel" aria-labelledby="ready-invoices-title">
                <header class="invoice-list-header">
                    <h1 id="ready-invoices-title">${t('tr.title')}</h1>
                    <span class="invoice-count">${t('common.invoiceCount', { count: '...' })}</span>
                </header>
                ${renderListControls()}

                <div class="invoice-list" aria-label="${t('tr.listLabel')}">
                    <p class="invoice-list-empty">${t('common.loading')}</p>
                </div>
            </section>

            <section class="invoice-detail-panel" aria-label="${t('tr.detailLabel')}">
                <div class="invoice-detail-header" aria-hidden="true"></div>
                <div class="invoice-detail-body" aria-live="polite">
                    <p class="empty-detail-message">${t('tr.choose')}</p>
                </div>
            </section>
        </section>
        ${renderPaymentModal()}
    `;

    // ---------------------------------------------------------------------
    // Payment window
    // ---------------------------------------------------------------------
    let payment = null;   // { data from /payments/for-invoice, selected: [ids], paymentId }

    function attachPaymentModal() {
        const backdrop = document.querySelector('.pay-modal-backdrop');
        const modal = document.querySelector('.pay-modal');
        const form = modal.querySelector('.pay-form');
        const tableBody = modal.querySelector('.pay-table tbody');
        const totalText = modal.querySelector('.pay-grand-total strong');
        const addButton = modal.querySelector('.pay-add-button');
        const addMenu = modal.querySelector('.pay-add-menu');
        const message = modal.querySelector('.pay-message');
        const draftButton = modal.querySelector('.pay-draft');
        const sendButton = modal.querySelector('.pay-send');
        const proofInput = form.elements.paymentProof;
        const proofName = modal.querySelector('.proof-file-name');
        const proofStatus = modal.querySelector('.proof-file-status');
        const savedProof = modal.querySelector('.pay-saved-proof');
        const confirm = document.querySelector('#payment-confirmation-modal');

        const byId = (id) => payment.data.candidates.find((invoice) => invoice.id === id);
        const selectedInvoices = () => payment.selected.map(byId).filter(Boolean);
        const total = () => selectedInvoices().reduce((sum, invoice) => sum + Number(invoice.amount), 0);

        function showMessage(text) {
            message.textContent = text;
            message.hidden = !text;
        }

        function setOpen(isOpen) {
            document.body.classList.toggle('pay-modal-open', isOpen);
            modal.setAttribute('aria-hidden', String(!isOpen));
            modal.inert = !isOpen;
            if (!isOpen) {
                closeMenu();
                payment = null;
            }
        }

        function renderTable() {
            const rows = selectedInvoices();
            tableBody.innerHTML = rows.length
                ? rows.map((invoice, index) => `
                    <tr>
                        <td>${index + 1}</td>
                        <td>${escapeHtml(invoice.invoice_code)}</td>
                        <td><span class="pay-status">${escapeHtml(t('tr.statusApproved'))}</span></td>
                        <td>${rupiah(invoice.amount)}</td>
                        <td>
                            <button class="pay-remove" type="button" data-id="${escapeHtml(invoice.id)}"
                                aria-label="${escapeHtml(t('tr.removeInvoice', { code: invoice.invoice_code }))}">${TRASH_ICON}</button>
                        </td>
                    </tr>
                `).join('')
                : `<tr class="pay-table-empty"><td colspan="5">${t('tr.noInvoicesYet')}</td></tr>`;
            totalText.textContent = rupiah(total());
        }

        function closeMenu() {
            addMenu.hidden = true;
            addButton.setAttribute('aria-expanded', 'false');
        }

        // "+ Tambah dokumen": the other approved invoices of this supplier and branch.
        function openMenu() {
            const others = payment.data.candidates.filter((invoice) => !payment.selected.includes(invoice.id));
            addMenu.innerHTML = others.length
                ? others.map((invoice) => `
                    <button class="pay-add-option" type="button" data-id="${escapeHtml(invoice.id)}">
                        <strong>${escapeHtml(invoice.invoice_code)}</strong>
                        <span>PO ${escapeHtml(invoice.po_number)} · ${rupiah(invoice.amount)}</span>
                    </button>
                `).join('')
                : `<p class="pay-add-empty">${t('tr.noOtherInvoices')}</p>`;
            addMenu.hidden = false;
            addButton.setAttribute('aria-expanded', 'true');
            addMenu.querySelector('button')?.focus();
        }

        function showProof(file) {
            if (file) {
                proofName.textContent = file.name;
                proofStatus.textContent = t('tr.ready');
                proofStatus.classList.add('is-ready');
            } else {
                const saved = payment?.data.draft?.proof_name;
                proofName.textContent = saved ? t('tr.savedProof', { name: saved }) : t('tr.noFile');
                proofStatus.textContent = saved ? t('tr.ready') : t('tr.required');
                proofStatus.classList.toggle('is-ready', Boolean(saved));
            }
        }

        // Opens the window for an invoice: its draft if it is in one, else a new payment with it.
        async function open(invoiceId) {
            const data = await apiRequest(`/payments/for-invoice/${encodeURIComponent(invoiceId)}`);
            payment = {
                data,
                paymentId: data.draft?.id ?? null,
                selected: data.draft ? [...data.draft.invoiceIds] : [data.invoice.id]
            };
            form.reset();
            showMessage('');
            modal.querySelector('#pay-modal-title').textContent = data.draft ? t('tr.editDraft') : t('tr.addPayment');
            form.elements.branch.value = data.branchName;
            form.elements.supplier.value = data.vendorName;
            form.elements.paidToAccount.innerHTML = data.bankAccounts.map((bank) => `
                <option value="${bank.account_index}">
                    ${escapeHtml(t('common.bankAccount', { bank: bank.bank_name, number: bank.account_number, holder: bank.account_holder }))}
                </option>
            `).join('');
            if (data.draft?.paid_to_account) form.elements.paidToAccount.value = String(data.draft.paid_to_account);
            if (data.draft?.payment_method) form.elements.paymentMethod.value = data.draft.payment_method;
            form.elements.paymentReference.value = data.draft?.payment_reference ?? '';
            savedProof.hidden = !data.draft?.proofUrl;
            if (data.draft?.proofUrl) {
                savedProof.href = data.draft.proofUrl;
                savedProof.textContent = t('tr.openSavedProof');
            }
            showProof(null);
            renderTable();
            if (!data.bankAccounts.length) {
                showMessage(t('tr.noBank'));
            }
            sendButton.disabled = !data.bankAccounts.length;
            setOpen(true);
            form.elements.paidToAccount.focus();
        }

        function requestBody() {
            const body = new FormData();
            if (payment.paymentId) body.append('paymentId', payment.paymentId);
            body.append('invoiceIds', JSON.stringify(payment.selected));
            body.append('paidToAccount', form.elements.paidToAccount.value);
            body.append('paymentMethod', form.elements.paymentMethod.value);
            body.append('paymentReference', form.elements.paymentReference.value.trim());
            const file = proofInput.files?.[0];
            if (file) body.append('paymentProof', file, file.name);
            return body;
        }

        function setBusy(isBusy) {
            draftButton.disabled = isBusy;
            sendButton.disabled = isBusy || !payment?.data.bankAccounts.length;
        }

        proofInput.addEventListener('change', () => {
            const file = proofInput.files?.[0];
            showMessage('');
            if (file && !(file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf'))) {
                proofInput.value = '';
                showMessage(t('tr.pdfOnly'));
            } else if (file && file.size > MAX_PROOF_BYTES) {
                proofInput.value = '';
                showMessage(t('tr.max5'));
            }
            showProof(proofInput.files?.[0]);
        });

        addButton.addEventListener('click', () => (addMenu.hidden ? openMenu() : closeMenu()));
        addMenu.addEventListener('click', (event) => {
            const option = event.target.closest('.pay-add-option');
            if (!option) return;
            payment.selected.push(option.dataset.id);
            closeMenu();
            renderTable();
            showMessage('');
            addButton.focus();
        });
        document.addEventListener('click', (event) => {
            if (!addMenu.hidden && !event.target.closest('.pay-add')) closeMenu();
        });
        tableBody.addEventListener('click', (event) => {
            const remove = event.target.closest('.pay-remove');
            if (!remove) return;
            payment.selected = payment.selected.filter((id) => id !== remove.dataset.id);
            renderTable();
        });

        // "Simpan draf": keeps the invoices, the fields and the proof (if chosen) for later.
        // A draft with every invoice removed is deleted.
        draftButton.addEventListener('click', async () => {
            if (!payment.selected.length && !payment.paymentId) {
                showMessage(t('tr.needInvoice'));
                return;
            }
            setBusy(true);
            try {
                const result = await apiRequest('/payments/draft', { method: 'POST', body: requestBody() });
                const count = payment.selected.length;
                setOpen(false);
                await loadInvoices(result.deleted ? t('tr.draftDeleted') : t('tr.draftSaved', { count }));
            } catch (error) {
                showMessage(error.message);
            } finally {
                setBusy(false);
            }
        });

        // "Bayar dan Kirim": check, ask, then pay every invoice in the table.
        form.addEventListener('submit', (event) => {
            event.preventDefault();
            closeMenu();
            if (!payment.selected.length) {
                showMessage(t('tr.needInvoice'));
                return;
            }
            if (!form.elements.paymentReference.value.trim()) {
                showMessage(t('tr.needReference'));
                form.elements.paymentReference.focus();
                return;
            }
            if (!proofInput.files?.length && !payment.data.draft?.proof_name) {
                showMessage(t('tr.proofMissing'));
                return;
            }
            const account = form.elements.paidToAccount.selectedOptions[0]?.textContent.trim() ?? '';
            confirm.querySelector('#payment-confirmation-message').textContent = t('tr.confirmPay', {
                count: payment.selected.length, total: rupiah(total()), account
            });
            confirm.hidden = false;
            confirm.querySelector('.payment-confirmation-cancel').focus();
        });

        const closeConfirm = () => {
            confirm.hidden = true;
            sendButton.focus();
        };
        confirm.querySelector('.payment-confirmation-cancel').addEventListener('click', closeConfirm);
        confirm.addEventListener('click', (event) => {
            if (event.target === confirm) closeConfirm();
        });
        confirm.querySelector('.payment-confirmation-accept').addEventListener('click', async () => {
            confirm.hidden = true;
            setBusy(true);
            sendButton.textContent = t('tr.processing');
            try {
                const result = await apiRequest('/payments/pay', { method: 'POST', body: requestBody() });
                setOpen(false);
                await loadInvoices(t('tr.paidMany', { count: result.invoices.length, total: rupiah(result.total) }));
            } catch (error) {
                showMessage(error.message);
            } finally {
                setBusy(false);
                sendButton.textContent = t('tr.pay');
            }
        });

        modal.querySelector('.pay-modal-close').addEventListener('click', () => setOpen(false));
        backdrop.addEventListener('click', () => setOpen(false));
        document.addEventListener('keydown', (event) => {
            if (event.key !== 'Escape') return;
            if (!confirm.hidden) {
                closeConfirm();
            } else if (!addMenu.hidden) {
                closeMenu();
                addButton.focus();
            } else if (document.body.classList.contains('pay-modal-open')) {
                setOpen(false);
            }
        });

        return { open };
    }

    // ---------------------------------------------------------------------
    // List + detail
    // ---------------------------------------------------------------------
    let paymentModal = null;

    function clearDetailHeader() {
        const header = document.querySelector('.invoice-detail-header');
        if (!header) return;
        header.innerHTML = '';
        header.classList.remove('ap-detail-header');
        header.setAttribute('aria-hidden', 'true');
    }

    async function loadInvoices(message = '') {
        const list = document.querySelector('.invoice-list');
        const count = document.querySelector('.invoice-count');
        const detailBody = document.querySelector('.invoice-detail-body');
        if (!list || !count || !detailBody) return;

        detailBody.classList.remove('has-payment-form');
        detailBody.innerHTML = `<p class="empty-detail-message">${escapeHtml(message || t('tr.choose'))}</p>`;
        clearDetailHeader();

        try {
            treasuryInvoices = await apiRequest('/invoices?status=approved,paid');
        } catch (error) {
            list.innerHTML = `<p class="invoice-list-empty">${escapeHtml(t('common.loadFailed', { error: error.message }))}</p>`;
            return;
        }
        renderInvoices();
    }

    let getControls = () => ({});

    // Draw the list from `treasuryInvoices` using the current search text and sort order
    // (dates here are when AP approved the invoice). Invoices in a draft say so.
    function renderInvoices() {
        const list = document.querySelector('.invoice-list');
        const count = document.querySelector('.invoice-count');
        const detailBody = document.querySelector('.invoice-detail-body');
        if (!list || !count || !detailBody) return;

        // The boxes: counts, and which one is pressed.
        const stats = document.querySelector('.tr-stats');
        if (stats) {
            stats.innerHTML = STAT_BOXES.map((kind) => `
                <button class="vendor-stat" type="button" data-status="${kind}" aria-pressed="${statusFilter === kind}">
                    <span class="vendor-stat-label">${escapeHtml(t(`tr.cardStatus.${kind}`))}</span>
                    <span class="vendor-stat-count">${treasuryInvoices.filter((invoice) => cardStatus(invoice) === kind).length}</span>
                </button>
            `).join('');
        }

        const controls = getControls();
        const source = treasuryInvoices.filter((invoice) => (statusFilter
            ? cardStatus(invoice) === statusFilter
            : invoice.status === 'approved'));
        const title = document.querySelector('#ready-invoices-title');
        if (title) title.textContent = statusFilter ? t(`tr.cardStatus.${statusFilter}`) : t('tr.title');
        // Paid invoices are dated by their payment, the rest by AP's approval.
        visible = filterAndSortInvoices(source, { ...controls, dateField: statusFilter === 'paid' ? 'paid_at' : 'ap_reviewed_at' });
        count.textContent = t('common.invoiceCount', { count: visible.length });
        list.innerHTML = visible.length
            ? visible.map((invoice, index) => {
                const kind = cardStatus(invoice);
                return renderInvoiceCard(invoice, index, t(`tr.cardStatus.${kind}`), kind);
            }).join('')
            : `<p class="invoice-list-empty">${source.length ? t('list.noMatch') : t({ '': 'tr.empty', unpaid: 'tr.empty', paid: 'tr.paidEmpty', draft: 'tr.draftEmpty' }[statusFilter])}</p>`;

        const invoiceCards = list.querySelectorAll('.invoice-card[data-invoice-index]');
        invoiceCards.forEach((invoiceCard) => {
            invoiceCard.addEventListener('click', async () => {
                const selected = visible[Number(invoiceCard.dataset.invoiceIndex)];
                if (!selected) return;

                invoiceCards.forEach((card) => {
                    card.classList.remove('is-selected');
                    card.setAttribute('aria-pressed', 'false');
                });
                invoiceCard.classList.add('is-selected');
                invoiceCard.setAttribute('aria-pressed', 'true');

                try {
                    const invoice = await apiRequest(`/invoices/${encodeURIComponent(selected.id)}`);
                    invoice.payment_id = selected.payment_id;
                    detailBody.classList.add('has-payment-form');
                    detailBody.innerHTML = invoice.status === 'paid' ? renderPaidDetails(invoice) : renderInvoiceDetails(invoice);
                    const header = document.querySelector('.invoice-detail-header');
                    header.innerHTML = renderDetailHeader(invoice);
                    header.classList.add('ap-detail-header');
                    header.removeAttribute('aria-hidden');

                    const openButton = detailBody.querySelector('.tr-open-payment');
                    openButton?.addEventListener('click', async () => {
                        openButton.disabled = true;
                        try {
                            await paymentModal.open(invoice.id);
                        } catch (error) {
                            window.alert(error.message);
                        } finally {
                            openButton.disabled = false;
                        }
                    });
                } catch (error) {
                    clearDetailHeader();
                    detailBody.innerHTML = `<p class="empty-detail-message">${escapeHtml(error.message)}</p>`;
                }
            });
        });
    }

    function attachListeners() {
        const panel = document.querySelector('.invoice-list-panel');
        if (panel) getControls = attachListControls(panel, renderInvoices);

        // A status box shows only that status; pressing it again shows everything to pay.
        // Changing the filter clears the detail panel.
        statusFilter = '';
        document.querySelector('.tr-stats')?.addEventListener('click', (event) => {
            const box = event.target.closest('.vendor-stat');
            if (!box) return;
            statusFilter = statusFilter === box.dataset.status ? '' : box.dataset.status;
            const detailBody = document.querySelector('.invoice-detail-body');
            detailBody.classList.remove('has-payment-form');
            detailBody.innerHTML = `<p class="empty-detail-message">${escapeHtml(t('tr.choose'))}</p>`;
            clearDetailHeader();
            renderInvoices();
            document.querySelector(`.tr-stats .vendor-stat[data-status="${box.dataset.status}"]`)?.focus();
        });
        paymentModal = attachPaymentModal();
        loadInvoices();
    }

    return { html, attachListeners };
}
