# Zenvora WhatsApp Sender

Ye repo Zenvora store ke WhatsApp order messages bhejti hai — bina kisi
always-on server ke. GitHub Actions har 5 minute `sender.js` chalata hai:
wo store se queued messages leta hai, WhatsApp (Baileys) se bhejta hai, aur
result store ko wapas bata deta hai. Message 5-10 minute late ja sakta hai,
ye manzoor hai.

## Secret set karna (ek dafa)

Token code mein kabhi nahi likha jata — ye repo public hai. Token sirf
GitHub secret mein rehta hai:

1. Repo → **Settings** → **Secrets and variables** → **Actions**
2. **New repository secret**
3. Name: `WA_API_TOKEN`, Value: wahi token jo Zenvora admin ki WhatsApp
   settings mein `whatsapp_api_token` hai

## Pairing (WhatsApp link karna)

1. Repo → **Actions** tab → **Zenvora WhatsApp Sender** → **Run workflow**
2. Zenvora admin ka WhatsApp page kholo — wahan QR code aayega
   (sender run ke dauran, takreeban 4 minute tak)
3. Phone par WhatsApp → **Settings → Linked Devices → Link a Device** →
   QR scan karo
4. Link ho jaye to admin page par connected number nazar aayega. Us ke
   baad har 5 minute wala schedule khud messages bhejta rahega

Agar QR scan na ho to koi masla nahi — agla scheduled run dobara QR
dikha dega.

## Rules

- Sirf asal order/customer messages. Bulk/broadcast bilkul nahi — ye
  tareeqa unofficial hai aur bulk se number ban ho sakta hai.
- Schedule sirf default branch se chalta hai. Public repo mein 60 din
  koi activity na ho to GitHub schedule band kar deta hai — kabhi kabhi
  chhota sa commit karte rehna.
- `server.js` purana always-on wala version hai (Render/Oracle ke liye);
  GitHub Actions par sirf `sender.js` chalta hai.
