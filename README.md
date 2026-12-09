# InfraBackup

Bóveda local cifrada (**AES-256-GCM + scrypt**), **respaldo híbrido GitHub + Local** con **escáner anti-secretos** y **panel visual en `localhost`** para **n8n**, **Render** y **Supabase** — 100 % Node.js nativo (**cero dependencias externas**).

---

## Arquitectura Híbrida Segura

| Capa | Dónde vive | Qué guarda | Protección |
| :--- | :--- | :--- | :--- |
| **Workflows sanitizados** | `workflows/` → **GitHub** (repo privado recomendado) | JSON limpios sin `pinData` ni `staticData` | Escáner anti-secretos *fail-closed* bloquea cualquier API key hardcodeada antes de escribir |
| **Bóveda de secretos** | `backups/` → **Solo Local** (en `.gitignore`) | Env vars de Render (`N8N_ENCRYPTION_KEY`), workflows completos y dump de Supabase | Cifrado autenticado AES-256-GCM + scrypt v2 |
| **Panel visual** | `http://127.0.0.1:4321` | Interfaz en 1 clic para usuarios no-code/low-code | Solo `127.0.0.1` + token CSRF por sesión |

---

## Inicio rápido (1 clic — recomendado)

### Windows
Haz doble clic en **`Abrir-InfraBackup.bat`** o ejecuta:
```powershell
npm run ui
```
Se abrirá `http://127.0.0.1:4321` en tu navegador. Desde ahí puedes:
1. Configurar tus credenciales localmente en `.env` y probar la conexión.
2. Hacer backup híbrido en 1 clic y ver si algún nodo tiene secretos hardcodeados.
3. Restaurar workflows seleccionados directo a n8n (siempre en `active: false`).
4. Generar el archivo de **GitHub Actions** para respaldos automáticos 24/7.

---

## Uso por terminal (CLI / Automatización)

```powershell
# 1. Diagnóstico de entorno, conectividad y alertas de seguridad
npm run check

# 2. Backup híbrido completo (Render + n8n + Supabase)
npm run backup

# O por servicio:
npm run backup:n8n
npm run backup:render
npm run backup:supabase

# 3. Restaurar workflows a n8n (siempre active:false)
npm run restore -- --n8n --from=workflows --apply --confirm
# o desde la bóveda cifrada local:
npm run restore -- --n8n --from=vault --apply --confirm

# 4. Ver DIFF y restaurar env vars en Render
npm run restore -- --render --apply
npm run restore -- --render --apply --confirm

# 5. Restaurar dump de Supabase en una BD destino
npm run restore -- --supabase --apply --confirm --target-db "postgresql://..."

# 6. Limpiar archivos descifrados temporales
npm run clean

# 7. Correr pruebas de seguridad del escáner y cifrado
npm test
```

---

## Seguridad incorporada
- **Sin `node_modules`:** cero dependencias de terceros (sin riesgo de *supply chain*).
- **Escáner anti-secretos:** bloquea tokens OpenAI/Stripe, GitHub, Slack, Google, AWS, JWT, Bearer, Basic Auth, Telegram, claves privadas y URLs de BD con contraseña; ignora expresiones seguras de n8n (`={{ $env.MI_CLAVE }}`).
- **Restauración segura:** workflows siempre importados inactivos (`active: false`), *diff* previo en Render y bloqueo anti-sobrescritura accidental en Supabase.
- **Logs enmascarados:** las credenciales en URLs o errores se redactan automáticamente.

---

## Conectar tu Dominio Propio (Uso Personal Privado)

Si quieres acceder a tu bóveda desde un dominio propio (ej. `https://backup.tudominio.com`) sin modificar el proyecto público ni abrir puertos en tu router:

### 1. Crea tu instancia personal separada
```powershell
git clone https://github.com/Ellio0t/InfraBackup.git NodyVault
cd NodyVault
git remote rename origin upstream
git remote set-url --push upstream no_push
```
*(Así podrás actualizar con `git pull upstream main` sin riesgo de subir datos personales al repo público).*

### 2. Configura tu dominio desde el portal (3 pasos)
Abre el panel (`npm run ui`), ve a la pestaña **Dominio Propio** y escribe tu subdominio:
1. **Instala `cloudflared`** (solo la primera vez):
   ```powershell
   winget install Cloudflare.cloudflared
   ```
2. **Inicia sesión y crea el túnel** (copia los comandos generados en la UI):
   ```powershell
   cloudflared tunnel login
   cloudflared tunnel create infrabackup
   cloudflared tunnel route dns infrabackup backup.tudominio.com
   ```
3. **Protege el acceso con Cloudflare Access (obligatorio antes de usar el dominio):**
   En **Cloudflare Zero Trust → Access → Applications → Add an application (Self-hosted)**, agrega `backup.tudominio.com` y crea una política que permita **únicamente tu correo electrónico**.
4. Haz clic en **Crear lanzador `Abrir-Con-Dominio.bat`** en la UI. Cada vez que lo abras, levantará el portal y el túnel cifrado automáticamente.

> **¿Prefieres un VPS 24/7?** La pestaña **Dominio Propio** también genera el `Caddyfile` listo con HTTPS automático y `basicauth` apuntando a `127.0.0.1:4321`.
