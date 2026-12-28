/**
 * Goes in the browser page, after the key form. With a read-only key, it says so, and hides everything
 * that has the class "write".
 */
export const READ_ONLY_PAGE = `
<style>#readOnly{max-width:640px;margin:0 auto 20px;text-align:center;font-size:13px;opacity:.75}body:not(.read-only) #readOnly,.read-only .write{display:none!important}</style>
<p id="readOnly" role="status">Your key is read-only, so nothing stored here can be changed.</p>
<script>
fetch('/access').then(response => (response.ok ? response.json() : {})).then(({ access }) => {
  document.body.classList.toggle('read-only', access === 'read_only');
}).catch(() => {});
</script>`;
