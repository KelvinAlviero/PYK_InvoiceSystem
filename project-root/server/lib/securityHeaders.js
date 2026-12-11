// Browser security headers on every response.
//
// Content-Security-Policy: the page may only load scripts, styles, images and API calls
// from this site. Even if a bug ever let someone's text be treated as HTML, an injected
// <script> or onerror="..." would not run. (Inline style="..." is allowed: the
// status tracker uses one, and styles cannot run code.)
// frame-ancestors 'none' + X-Frame-Options: other sites cannot show these pages in a
// frame, so nobody can lay fake buttons over the real ones (clickjacking).
const CONTENT_SECURITY_POLICY = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "connect-src 'self'",
    "font-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'"
].join('; ');

export function securityHeaders(req, res, next) {
    res.set({
        'Content-Security-Policy': CONTENT_SECURITY_POLICY,
        'X-Frame-Options': 'DENY',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'same-origin',
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()'
    });
    // Over HTTPS (Railway), tell browsers to always use HTTPS for this site from now on.
    if (req.secure) {
        res.set('Strict-Transport-Security', 'max-age=31536000');
    }
    next();
}
