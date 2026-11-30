#!/usr/bin/env node
/**
 * ROTAR LA CREDENCIAL DEL USUARIO DE DEMOSTRACIÓN DEL SANDBOX.
 *
 * Hermano de `sandbox-cerrar.mjs`, que cubre el super admin. Este cubre lo que quedaba
 * abierto: `sandbox.user@conversia.cl`, el panel de cliente del sandbox. Su contraseña se
 * escribió en `docs/HANDOFF_PLANNER_BLOQUE_B.md` y viajó en los commits `f70b8cef`/`cd47e658`
 * (4-oct-2026). Se quitó del archivo el 28-oct (#566), pero **este repositorio es público y el
 * historial de git es permanente**: quitarla del texto no la recupera. Mientras la cuenta
 * abriera con esa contraseña, lo publicado seguía sirviendo para entrar.
 *
 * Qué hace, y por qué cada parte:
 *   1. Pone una contraseña nueva, aleatoria, con el MISMO costo bcrypt que usa la aplicación.
 *   2. REVOCA las sesiones deslizantes del usuario en Redis. Cambiar la contraseña no echa a
 *      quien ya esté dentro: el refresh token vive por su cuenta y se renueva solo. Sin este
 *      paso la cuenta queda "rotada" y alguien podría seguir sentado adentro semanas.
 *   3. Asienta la acción en `audit_logs` (sin la contraseña, obviamente).
 *
 * La contraseña nueva NO se imprime: se escribe en un archivo FUERA del repositorio (por
 * defecto en Descargas) y solo se dice la ruta. Lo que se imprime queda en registros, y el
 * sentido de todo esto es justamente que no vuelva a quedar escrita en ninguna parte.
 *
 * Ensayo por defecto; escribe solo con `--aplicar`:
 *
 *   railway run -s Postgres -- railway run -s Redis -- node packages/database/scripts/sandbox-rotar-usuario.mjs
 *   railway run -s Postgres -- railway run -s Redis -- node packages/database/scripts/sandbox-rotar-usuario.mjs --aplicar
 *
 * Opciones:
 *   --aplicar          escribe de verdad (sin esto solo informa qué haría).
 *   --correo=<email>   otro correo EXACTO (nunca un patrón).
 *   --salida=<ruta>    dónde dejar la contraseña nueva.
 */
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { PrismaClient } from "@prisma/client";
import bcryptMod from "bcryptjs";

const bcrypt = bcryptMod.default ?? bcryptMod;
const aqui = dirname(fileURLToPath(import.meta.url));

// `ioredis` no es dependencia de este paquete: vive en apps/api. Se resuelve DESDE ahí en vez
// de sumarle una dependencia a packages/database por un script de operación.
const requireDesdeApi = createRequire(join(aqui, "..", "..", "..", "apps", "api", "package.json"));

const APLICAR = process.argv.includes("--aplicar");
const arg = (nombre) => {
  const hit = process.argv.find((a) => a.startsWith(`--${nombre}=`));
  return hit ? hit.slice(nombre.length + 3) : "";
};
const CORREO = arg("correo") || "sandbox.user@conversia.cl";

/** Costo bcrypt de la aplicación (auth.service.ts: ASVS 2.4, 12 es el mínimo actual). */
const COSTO_BCRYPT = 12;

/** Sin 0/O/1/l/I: esto lo va a copiar una persona a su gestor de contraseñas. */
const ALFABETO = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789-_";

function nuevaContrasena(largo = 24) {
  const n = ALFABETO.length;
  // Descarta los bytes del tramo que sobra para que el módulo no sesgue el alfabeto.
  const limite = 256 - (256 % n);
  let salida = "";
  while (salida.length < largo) {
    for (const b of randomBytes(largo)) {
      if (salida.length >= largo) break;
      if (b < limite) salida += ALFABETO[b % n];
    }
  }
  return salida;
}

/** Mismas claves que `refresh-session.service.ts`: `csess:<hash>` y el set `csess:user:<id>`. */
const claveSesion = (hash) => `csess:${hash}`;
const claveUsuario = (userId) => `csess:user:${userId}`;

async function revocarSesiones(userId) {
  const url = process.env.REDIS_PUBLIC_URL || process.env.REDIS_URL || "";
  if (!url) return { ok: false, motivo: "no hay REDIS_PUBLIC_URL ni REDIS_URL en el entorno", vivas: null };
  let redis;
  try {
    const Redis = requireDesdeApi("ioredis");
    const Ctor = Redis.default ?? Redis;
    redis = new Ctor(url, { maxRetriesPerRequest: 2, connectTimeout: 10000 });
    const hashes = await redis.smembers(claveUsuario(userId));
    if (!APLICAR) return { ok: true, vivas: hashes.length, revocadas: 0 };
    if (hashes.length) await redis.del(...hashes.map(claveSesion));
    await redis.del(claveUsuario(userId));
    return { ok: true, vivas: hashes.length, revocadas: hashes.length };
  } catch (e) {
    return { ok: false, motivo: String((e && e.message) || e).slice(0, 160), vivas: null };
  } finally {
    try {
      if (redis) redis.disconnect();
    } catch {
      /* da igual */
    }
  }
}

const prisma = new PrismaClient();

async function main() {
  console.log(APLICAR ? "MODO APLICAR — esto escribe en la base.\n" : "ENSAYO (sin --aplicar no se escribe nada).\n");

  // Por correo EXACTO y en todas las marcas: el mismo correo puede existir en `conversia` y en
  // `tubot`, y la contraseña publicada era la misma. Nunca por patrón.
  const usuarios = await prisma.user.findMany({
    where: { email: CORREO },
    select: {
      id: true,
      email: true,
      brand: true,
      name: true,
      mfaEnabled: true,
      lastLoginAt: true,
      createdAt: true,
      // `OrganizationUser` NO tiene relación `organization` en el schema (solo `user`): las orgs
      // se buscan aparte por id.
      memberships: { select: { organizationId: true, active: true } },
      passkeys: { select: { id: true } },
    },
  });

  if (usuarios.length === 0) {
    console.log(`✔ ${CORREO} no existe en ninguna marca: no hay nada que rotar.`);
    return;
  }

  const idsOrg = [...new Set(usuarios.flatMap((u) => u.memberships.map((m) => m.organizationId)))];
  const orgsPorId = new Map(
    (idsOrg.length ? await prisma.organization.findMany({ where: { id: { in: idsOrg } }, select: { id: true, name: true, slug: true, status: true } }) : []).map((o) => [o.id, o]),
  );

  const fecha = new Date().toISOString().slice(0, 10);
  const lineas = [
    "Credenciales rotadas del usuario de demostración del sandbox de Conversia.",
    `Fecha: ${new Date().toISOString()}`,
    "",
    "Guardalas en tu gestor de contraseñas y BORRA ESTE ARCHIVO.",
    "La contraseña anterior estaba publicada en el historial de git del repositorio (que es público).",
    "",
  ];

  for (const u of usuarios) {
    const orgs =
      u.memberships
        .map((m) => {
          const o = orgsPorId.get(m.organizationId);
          return `${(o && o.name) || m.organizationId} (${(o && o.slug) || "?"}, ${(o && o.status) || "?"}${m.active ? "" : ", membresía inactiva"})`;
        })
        .join(", ") || "sin organización";
    console.log(`• ${u.email} · marca ${u.brand} · ${u.name}`);
    console.log(`  organizaciones: ${orgs}`);
    console.log(`  MFA: ${u.mfaEnabled ? "activo" : "NO"} · passkeys: ${u.passkeys.length} · último ingreso: ${u.lastLoginAt ? u.lastLoginAt.toISOString() : "nunca"}`);

    const sesiones = await revocarSesiones(u.id);
    if (!sesiones.ok) console.log(`  sesiones vivas: NO SE PUDO MIRAR (${sesiones.motivo})`);
    else if (!APLICAR) console.log(`  sesiones deslizantes vivas ahora mismo: ${sesiones.vivas} (se revocarían con --aplicar)`);
    else console.log(`  sesiones deslizantes revocadas: ${sesiones.revocadas}`);

    if (!APLICAR) {
      console.log("  → con --aplicar: contraseña nueva aleatoria y sesiones revocadas.\n");
      continue;
    }

    const clara = nuevaContrasena();
    await prisma.user.update({ where: { id: u.id }, data: { passwordHash: bcrypt.hashSync(clara, COSTO_BCRYPT) } });
    await prisma.auditLog
      .create({
        data: {
          organizationId: (u.memberships[0] && u.memberships[0].organizationId) || null,
          actorType: "script",
          actorId: "sandbox-rotar-usuario",
          action: "user.password.rotated",
          entityType: "user",
          entityId: u.id,
          before: { email: u.email, brand: u.brand, motivo: "la contraseña anterior viajó en el historial público del repositorio" },
          after: { sesionesRevocadas: sesiones.revocadas === undefined ? null : sesiones.revocadas },
        },
      })
      .catch(() => undefined);

    lineas.push(`Marca:       ${u.brand}`, `Correo:      ${u.email}`, `Contraseña:  ${clara}`, "");
    console.log("  ✔ contraseña ROTADA (la nueva no se imprime: va al archivo de salida).\n");
  }

  if (APLICAR) {
    const base = process.env.USERPROFILE || process.env.HOME || ".";
    const destino = arg("salida") || join(base, "Downloads", `conversia-sandbox-credencial-${fecha}.txt`);
    writeFileSync(destino, lineas.join("\n"), "utf8");
    console.log(`Contraseña(s) nueva(s) escritas en:\n  ${destino}`);
    console.log("Está FUERA del repositorio a propósito, para que no pueda terminar en un commit.");
    console.log("\nAviso honesto: un access token ya emitido sigue siendo válido hasta 12 h (no hay lista");
    console.log("negra de JWT). La rotación + la revocación cierran la puerta; el que ya estuviera dentro");
    console.log("se cae en cuanto su token caduque, como máximo 12 h.");
  }
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
