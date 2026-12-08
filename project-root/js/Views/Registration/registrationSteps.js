import { t } from '../../i18n.js';

const BANKS = ['BCA', 'BRI', 'BNI', 'Mandiri'];

function bankFieldset(n, prefix) {
    return `
        <fieldset class="login-fieldset">
            <legend>${t('register.bank', { n })}</legend>
            <div class="login-field">
                <label for="bank-${prefix}-name">${t('register.bankName')}</label>
                <select id="bank-${prefix}-name" name="bank${prefix === 'one' ? 'One' : 'Two'}Name" required>
                    <option value="" selected disabled>${t('register.chooseBank')}</option>
                    ${BANKS.map((bank) => `<option value="${bank}">${bank}</option>`).join('')}
                </select>
            </div>
            <div class="login-field">
                <label for="bank-${prefix}-number">${t('register.bankNumber')}</label>
                <input id="bank-${prefix}-number" name="bank${prefix === 'one' ? 'One' : 'Two'}Number" type="text" required>
            </div>
            <div class="login-field">
                <label for="bank-${prefix}-owner">${t('register.bankOwner')}</label>
                <input id="bank-${prefix}-owner" name="bank${prefix === 'one' ? 'One' : 'Two'}Owner" type="text" required>
            </div>
        </fieldset>
    `;
}

function textField(id, name, labelKey, type = 'text') {
    return `
        <div class="login-field">
            <label for="${id}">${t(labelKey)}</label>
            <input id="${id}" name="${name}" type="${type}" required>
        </div>
    `;
}

// Each step's fields are built when the step is shown, so they follow the chosen language.
// Only these are asked for; the other company details stay empty in the database.
export const registrationSteps = [
    {
        titleKey: 'register.step1',
        fields: () => `
            ${textField('vendor-name', 'vendorName', 'register.vendorName')}
            <div class="login-field">
                <label for="register-email">${t('login.email')}</label>
                <input id="register-email" name="email" type="email" autocomplete="username" required>
            </div>
            <div class="login-field">
                <label for="register-password">${t('login.password')}</label>
                <input id="register-password" name="password" type="password" autocomplete="new-password" minlength="8" required>
            </div>
            ${textField('pic-name', 'picName', 'register.picName')}
            ${textField('pic-contact', 'picContact', 'register.picContact', 'tel')}
        `
    },
    {
        titleKey: 'register.step2',
        fields: () => `
            ${bankFieldset(1, 'one')}
            ${bankFieldset(2, 'two')}
        `
    }
];
