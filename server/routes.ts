import { createHmac } from "crypto";
import { timingSafeEqual } from "crypto";
import type { Express } from "express";
import { createServer, type Server } from "http";
import { storage } from "./storage.js";
import { insertBookingSchema } from "../shared/schema.js";
import { execa } from "execa";
import path from "path";
import fs from "fs";
import multer from "multer";
import pg from "pg";
import express from "express";

const { Pool } = pg;

// PostgreSQL connection pool
const pool = new Pool({
  connectionString: process.env.DATABASE_URL
});

const uploadStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    const uploadDir = path.join(process.cwd(), "public", "uploads");
    if (!fs.existsSync(uploadDir)) {
      fs.mkdirSync(uploadDir, { recursive: true });
    }
    cb(null, uploadDir);
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
    const ext = path.extname(file.originalname);
    cb(null, `comprobante-${uniqueSuffix}${ext}`);
  }
});

const upload = multer({ 
  storage: uploadStorage,
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/')) {
      cb(null, true);
    } else {
      cb(new Error('Solo se permiten imágenes'));
    }
  }
});

// Multer for media uploads (images + videos) - stores to temp then converts to base64
const mediaUploadStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    const uploadDir = path.join(process.cwd(), "public", "uploads");
    if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
    cb(null, uploadDir);
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
    const ext = path.extname(file.originalname);
    cb(null, `media-${uniqueSuffix}${ext}`);
  }
});

const uploadMedia = multer({
  storage: mediaUploadStorage,
  limits: { fileSize: 200 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/') || file.mimetype.startsWith('video/')) {
      cb(null, true);
    } else {
      cb(new Error('Solo se permiten imágenes y videos'));
    }
  }
});

const normalizeDateOnly = (value: unknown): string | null => {
  if (typeof value !== "string" || !value.trim()) return null;
  const date = value.trim().substring(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : null;
};

const getDiscountDateRuleError = (
  discount: any,
  fechaInicio?: unknown,
  fechaFin?: unknown,
): string | null => {
  const bookingStart = normalizeDateOnly(fechaInicio);
  const bookingEnd = normalizeDateOnly(fechaFin);

  // Codes can still be checked before dates are selected in the booking form.
  if (!bookingStart || !bookingEnd) return null;
  if (bookingEnd < bookingStart) return "Las fechas de la reserva no son válidas.";

  const promoStart = normalizeDateOnly(discount.fechaInicio);
  const promoEnd = normalizeDateOnly(discount.fechaFin);
  if ((promoStart && bookingStart < promoStart) || (promoEnd && bookingEnd > promoEnd)) {
    return `Este código solo es válido del ${promoStart || "inicio"} al ${promoEnd || "fin"}.`;
  }

  const nights = Math.max(
    1,
    Math.round(
      (Date.parse(`${bookingEnd}T12:00:00Z`) - Date.parse(`${bookingStart}T12:00:00Z`)) /
        (1000 * 60 * 60 * 24),
    ),
  );
  const maxDays = Number(discount.duracionDias);
  if (Number.isFinite(maxDays) && maxDays > 0 && nights > maxDays) {
    return `Este código solo aplica a reservas de máximo ${maxDays} día${maxDays === 1 ? "" : "s"}.`;
  }

  const allowedDays = Array.isArray(discount.diasSemana)
    ? discount.diasSemana.map((day: unknown) => Number(day)).filter((day: number) => day >= 0 && day <= 6)
    : [];
  if (allowedDays.length > 0) {
    const startMs = Date.parse(`${bookingStart}T12:00:00Z`);
    for (let dayIndex = 0; dayIndex < nights; dayIndex += 1) {
      const day = new Date(startMs + dayIndex * 24 * 60 * 60 * 1000).getUTCDay();
      if (!allowedDays.includes(day)) {
        return "Este código no aplica a uno o más días de la semana seleccionados.";
      }
    }
  }

  return null;
};

async function ensurePostgresSchema() {
  try {
    // Ensure the reservas table exists with all required columns
    await pool.query(`
      CREATE TABLE IF NOT EXISTS reservas (
        id SERIAL PRIMARY KEY,
        plan VARCHAR(255),
        camping VARCHAR(100),
        unidad VARCHAR(100),
        fecha_inicio VARCHAR(50),
        fecha_fin VARCHAR(50),
        adicionales TEXT,
        total INTEGER DEFAULT 0,
        abono INTEGER DEFAULT 0,
        saldo INTEGER DEFAULT 0,
        nombre VARCHAR(255),
        telefono VARCHAR(50),
        email VARCHAR(255),
        estado INTEGER DEFAULT 1,
        referencia VARCHAR(50) UNIQUE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        comprobante TEXT,
        cedula VARCHAR(50),
        observaciones TEXT
      )
    `);
    console.log("PostgreSQL schema verified");
    // Add cedula column if it doesn't exist yet (migration for existing databases)
    await pool.query(`ALTER TABLE reservas ADD COLUMN IF NOT EXISTS cedula VARCHAR(50)`);
    await pool.query(`ALTER TABLE reservas ADD COLUMN IF NOT EXISTS observaciones TEXT`);
    await pool.query(`ALTER TABLE reservas ADD COLUMN IF NOT EXISTS hora_llegada VARCHAR(10)`);
    await pool.query(`ALTER TABLE reservas ADD COLUMN IF NOT EXISTS hora_salida VARCHAR(10)`);
  } catch (error) {
    console.error("Error ensuring PostgreSQL schema:", error);
  }
  // Media files table — separate block so a duplicate-sequence error doesn't abort everything
  try {
    const tableCheck = await pool.query(`
      SELECT EXISTS (
        SELECT FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = 'media_files'
      )
    `);
    if (!tableCheck.rows[0].exists) {
      // Drop any orphaned sequence from a previous partial creation attempt
      await pool.query(`DROP SEQUENCE IF EXISTS media_files_id_seq`);
      await pool.query(`
        CREATE TABLE media_files (
          id SERIAL PRIMARY KEY,
          data TEXT NOT NULL,
          mime_type VARCHAR(100) NOT NULL,
          created_at TIMESTAMP DEFAULT NOW()
        )
      `);
      console.log("media_files table created");
    }
  } catch (error) {
    console.error("Error creating media_files table:", error);
  }
}

export async function registerRoutes(
  httpServer: Server,
  app: Express
): Promise<Server> {
  await ensurePostgresSchema();

  // ---- API de solo lectura para la hoja de cálculo (protegida con clave) ----
  const requireApiKey = (req: any, res: any, next: any) => {
    const expected = process.env.ONA_API_KEY || "";
    const provided = String(req.get("x-api-key") || req.query.key || "");
    const a = Buffer.from(provided);
    const b = Buffer.from(expected);
    if (!expected || a.length !== b.length || !timingSafeEqual(a, b)) {
      return res.status(401).json({ error: "No autorizado" });
    }
    next();
  };

  const SHEET_FIELDS = [
    "referencia", "nombre", "telefono", "email", "plan", "unidad",
    "fecha_inicio", "fecha_fin", "adicionales", "total", "abono", "saldo",
    "estado", "created_at",
  ];

  // Evita que un texto que empiece con = + - @ se ejecute como fórmula en la hoja
  const safeCell = (value: any) => {
    if (value === null || value === undefined) return "";
    if (value instanceof Date) return value.toISOString();
    const text = String(value);
    return /^[=+\-@]/.test(text) ? "'" + text : text;
  };

  // ---- ADMIN_AUTH_V1: autenticación de administrador con cookie firmada ----
  const ADMIN_COOKIE = "ona_admin";
  const ADMIN_TTL_MS = 8 * 60 * 60 * 1000;
  const signPart = (data: string) =>
    createHmac("sha256", process.env.ADMIN_TOKEN_SECRET || "").update(data).digest("base64url");

  const issueAdminToken = (user: any) => {
    const body = Buffer.from(JSON.stringify({
      id: user.id, email: user.email, rol: user.rol, exp: Date.now() + ADMIN_TTL_MS,
    })).toString("base64url");
    return body + "." + signPart(body);
  };

  const readAdmin = (req: any): any | null => {
    if ((process.env.ADMIN_TOKEN_SECRET || "").length < 32) return null; // sin secreto: todo cerrado
    const raw = String(req.headers.cookie || "")
      .split(";").map((c: string) => c.trim())
      .find((c: string) => c.startsWith(ADMIN_COOKIE + "="));
    if (!raw) return null;
    const [body, sig] = raw.slice(ADMIN_COOKIE.length + 1).split(".");
    if (!body || !sig) return null;
    const a = Buffer.from(sig);
    const b = Buffer.from(signPart(body));
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    try {
      const data = JSON.parse(Buffer.from(body, "base64url").toString());
      if (!data.exp || data.exp < Date.now()) return null;
      if (data.rol !== "admin" && data.rol !== "superadmin") return null;
      return data;
    } catch {
      return null;
    }
  };

  // Rutas que usa la reserva pública. Todo lo demás de /api exige administrador.
  const PUBLIC_ANY = new Set([
    "/login.php", "/logout.php", "/check-session.php", "/get-ocupacion.php",
    "/crear-reserva.php", "/confirmar-pago", "/validate-discount",
    "/reservas-sheet", // esta lleva su propia clave de API
  ]);
  const PUBLIC_GET = new Set([
    "/addons", "/campings", "/unit-blocks", "/settings",
    "/plans/active", "/plan-blocks", "/tarifas",
  ]);

  app.use("/api", (req: any, res: any, next: any) => {
    const p = req.path.replace(/\/+$/, "") || "/";
    if (req.method === "OPTIONS") return next();
    if (PUBLIC_ANY.has(p)) return next();
    if ((req.method === "GET" || req.method === "HEAD") && PUBLIC_GET.has(p)) return next();
    const admin = readAdmin(req);
    if (admin) {
      req.admin = admin;
      return next();
    }
    return res.status(401).json({ error: "No autorizado" });
  });

  app.get("/api/reservas-sheet", requireApiKey, async (req, res) => {
    try {
      const result = await pool.query(
        "SELECT " + SHEET_FIELDS.join(", ") + " FROM reservas ORDER BY created_at DESC"
      );
      const rows = result.rows.map((row: any) =>
        SHEET_FIELDS.map((field) => safeCell(row[field]))
      );
      res.set("Cache-Control", "no-store");
      if (req.query.format === "csv") {
        const esc = (cell: string) => '"' + cell.replace(/"/g, '""') + '"';
        const csv = [SHEET_FIELDS, ...rows].map((r) => r.map(esc).join(",")).join("\n");
        res.type("text/csv").send(csv);
      } else {
        res.json({ headers: SHEET_FIELDS, rows });
      }
    } catch (error: any) {
      console.error("Database Error:", error);
      res.status(500).json({ error: "Error al leer las reservas" });
    }
  });

  app.get("/api/listar-reservas.php", async (req, res) => {
    try {
      const result = await pool.query("SELECT * FROM reservas ORDER BY created_at DESC");
      res.json(result.rows);
    } catch (error: any) {
      console.error("Database Error:", error);
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/api/get-ocupacion.php", async (req, res) => {
    try {
      const unidadId = req.query.unidadId;
      const campingData: any[] = fs.existsSync(campingsFile)
        ? JSON.parse(fs.readFileSync(campingsFile, "utf-8"))
        : [];
      const requestedUnit = unidadId
        ? campingData.find((camping) => camping.id === Number(unidadId))?.name
        : null;
      const result = requestedUnit
        ? await pool.query(
            "SELECT fecha_inicio, fecha_fin, unidad FROM reservas WHERE estado != 3 AND unidad = $1",
            [requestedUnit],
          )
        : await pool.query(
            "SELECT fecha_inicio, fecha_fin, unidad FROM reservas WHERE estado != 3",
          );
      res.json(result.rows);
    } catch (error: any) {
      console.error("Database Error:", error);
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/cancelar-reserva.php", async (req, res) => {
    const { referencia } = req.body;
    if (!referencia) return res.status(400).json({ success: false, error: "Referencia no proporcionada" });

    try {
      // Si es un bloqueo admin (referencia empieza por BLOCK-), lo eliminamos físicamente de la DB
      if (referencia.startsWith('BLOCK-')) {
        const trimmedReferencia = referencia.trim();
        console.log("Intentando eliminar bloqueo físico:", `'${trimmedReferencia}'`);
        
        // Primero verificamos si existe
        const existingResult = await pool.query("SELECT * FROM reservas WHERE TRIM(referencia) ILIKE $1", [trimmedReferencia]);
        
        if (existingResult.rows.length === 0) {
          // Intentar buscar por coincidencia parcial
          console.warn("No se encontró por referencia, buscando coincidencias parciales...");
          const possibleResult = await pool.query("SELECT * FROM reservas WHERE referencia ILIKE $1", [`%${trimmedReferencia}%`]);
          if (possibleResult.rows.length > 0) {
            console.log("Encontrada coincidencia parcial:", possibleResult.rows[0].referencia);
            await pool.query("DELETE FROM reservas WHERE id = $1", [possibleResult.rows[0].id]);
            return res.json({ success: true, note: "Eliminado por coincidencia parcial" });
          }
          
          console.warn("Bloqueo no encontrado en DB:", `'${trimmedReferencia}'`);
          return res.status(404).json({ success: false, error: "Bloqueo no encontrado" });
        }

        const result = await pool.query("DELETE FROM reservas WHERE id = $1", [existingResult.rows[0].id]);
        
        if (result.rowCount === 0) {
          return res.status(404).json({ success: false, error: "Error al eliminar" });
        }
        return res.json({ success: true });
      } else {
        // Si es reserva normal, la cancelamos (estado 3)
        const result = await pool.query("UPDATE reservas SET estado = 3 WHERE referencia = $1", [referencia]);
        if (result.rowCount === 0) {
          return res.status(404).json({ success: false, error: "Reserva no encontrada" });
        }
        return res.json({ success: true });
      }
    } catch (error: any) {
      console.error("Delete Error:", error);
      res.status(500).json({ success: false, error: error.message });
    }
  });

  app.post("/api/marcar-saldo-pagado.php", async (req, res) => {
    const { referencia } = req.body;
    try {
      await pool.query("UPDATE reservas SET estado = 2, saldo = 0 WHERE referencia = $1", [referencia]);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  app.post("/api/marcar-completada.php", async (req, res) => {
    const { referencia } = req.body;
    try {
      await pool.query("UPDATE reservas SET estado = 4 WHERE referencia = $1", [referencia]);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  app.post("/api/actualizar-reserva.php", async (req, res) => {
    const { referencia, fecha_inicio, fecha_fin, unidad, nombre, email, telefono, cedula, plan, total, abono, estado, adicionales, observaciones } = req.body;
    if (!referencia) return res.status(400).json({ success: false, error: "Faltan datos" });

    try {
      // Si el estado es null o undefined, no lo actualizamos. 
      // Pero si viene, permitimos cualquier valor (1: Pendiente, 2: Confirmado, 3: Cancelado, 4: Completado)
      const camping = unidad ? unidad.split(' ')[0] : null;
      const totalNum = total !== undefined ? parseFloat(total) : undefined;
      const abonoNum = abono !== undefined ? parseFloat(abono) : undefined;
      const saldo = (totalNum !== undefined && abonoNum !== undefined) ? Math.max(0, totalNum - abonoNum) : undefined;
      
      const updates: string[] = [];
      const params: any[] = [];
      let paramIndex = 1;

      if (fecha_inicio) { updates.push(`fecha_inicio = $${paramIndex++}`); params.push(fecha_inicio.length === 10 ? fecha_inicio + "T12:00:00" : fecha_inicio); }
      if (fecha_fin) { updates.push(`fecha_fin = $${paramIndex++}`); params.push(fecha_fin.length === 10 ? fecha_fin + "T12:00:00" : fecha_fin); }
      if (unidad) { updates.push(`unidad = $${paramIndex++}`); params.push(unidad); }
      if (camping) { updates.push(`camping = $${paramIndex++}`); params.push(camping); }
      if (nombre) { updates.push(`nombre = $${paramIndex++}`); params.push(nombre); }
      if (email) { updates.push(`email = $${paramIndex++}`); params.push(email); }
      if (telefono) { updates.push(`telefono = $${paramIndex++}`); params.push(telefono); }
      if (cedula !== undefined) { updates.push(`cedula = $${paramIndex++}`); params.push(cedula || null); }
      if (plan) { updates.push(`plan = $${paramIndex++}`); params.push(plan); }
      if (totalNum !== undefined) { updates.push(`total = $${paramIndex++}`); params.push(totalNum); }
      if (abonoNum !== undefined) { updates.push(`abono = $${paramIndex++}`); params.push(abonoNum); }
      if (saldo !== undefined) { updates.push(`saldo = $${paramIndex++}`); params.push(saldo); }
      if (estado !== undefined) { 
        const estadoInt = parseInt(estado);
        updates.push(`estado = $${paramIndex++}`); 
        params.push(estadoInt); 
      }
      if (adicionales !== undefined) {
        updates.push(`adicionales = $${paramIndex++}`);
        params.push(adicionales !== null ? JSON.stringify(adicionales) : null);
      }
      if (observaciones !== undefined) {
        updates.push(`observaciones = $${paramIndex++}`);
        params.push(observaciones ? String(observaciones).trim() : null);
      }

      if (updates.length === 0) return res.json({ success: true, message: "No updates provided" });

      const query = `UPDATE reservas SET ${updates.join(", ")} WHERE referencia = $${paramIndex}`;
      params.push(referencia);

      const result = await pool.query(query, params);
      if (result.rowCount === 0) {
        return res.status(404).json({ success: false, error: "Reserva no encontrada" });
      }
      res.json({ success: true });
    } catch (error: any) {
      console.error("Update Error:", error);
      res.status(500).json({ success: false, error: error.message });
    }
  });

  app.post("/api/bulk-actions.php", async (req, res) => {
    const { action, referencias } = req.body;
    if (!referencias || !Array.isArray(referencias)) return res.status(400).json({ success: false, error: "Datos invalidos" });

    try {
      const placeholders = referencias.map((_, i) => `$${i + 1}`).join(',');
      
      if (action === 'delete') {
        await pool.query(`DELETE FROM reservas WHERE referencia IN (${placeholders})`, referencias);
      } else if (action === 'hide') {
        await pool.query(`UPDATE reservas SET estado = 5 WHERE referencia IN (${placeholders})`, referencias);
      }

      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  const guardarHoraSalida = async (plan: any, referencia: string) => {
    try {
      const planes: any[] = JSON.parse(fs.readFileSync(path.join(process.env.DATA_DIR || "/home/u211298421/data/api", "plans.json"), "utf-8"));
      const p = planes.find((x) => String(x.nombre || "").trim() === String(plan || "").trim() || String(x.id) === String(plan));
      if (p && /^\d{2}:\d{2}$/.test(p.checkOutTime || "")) {
        await pool.query("UPDATE reservas SET hora_salida = $1 WHERE referencia = $2", [p.checkOutTime, referencia]);
      }
    } catch (e: any) {
      console.error("hora_salida:", e.message);
    }
  };

  app.post("/api/crear-reserva-manual.php", async (req, res) => {
    const { nombre, email, telefono, cedula, unidad, fecha_inicio, fecha_fin, plan, total, abono, estado, observaciones, adicionales } = req.body;
    
    try {
      // Check if the specific unit is already taken for these dates
      // Normalize dates to YYYY-MM-DD for stable comparison
      const startOnly = fecha_inicio.substring(0, 10);
      const endOnly = fecha_fin.substring(0, 10);

      const existingBooking = await pool.query(
        `SELECT id FROM reservas 
         WHERE unidad = $1 AND estado != 3 
         AND LEFT(fecha_inicio::text, 10) < $2 
         AND LEFT(fecha_fin::text, 10) > $3`,
        [unidad, endOnly, startOnly]
      );

      if (existingBooking.rows.length > 0) {
        return res.status(400).json({ 
          success: false, 
          error: "Esta unidad ya se encuentra reservada para las fechas seleccionadas." 
        });
      }

      const camping = unidad.split(' ')[0];
      const referencia = `MAN-${Math.random().toString(36).substr(2, 6).toUpperCase()}`;
      const saldo = Math.max(0, total - abono);
      
      // Ajustar a zona horaria de Bogotá (UTC-5)
      const bogotaTime = new Date(new Date().getTime() - (5 * 60 * 60 * 1000));
      const createdAt = bogotaTime.toISOString().replace('T', ' ').substr(0, 19);
      
      const fechaInicioNorm = fecha_inicio.length === 10 ? fecha_inicio + "T12:00:00" : fecha_inicio;
      const fechaFinNorm = fecha_fin.length === 10 ? fecha_fin + "T12:00:00" : fecha_fin;

      await pool.query(
        `INSERT INTO reservas (
          plan, camping, unidad, fecha_inicio, fecha_fin, total, abono, saldo, nombre, telefono, email, estado, referencia, created_at, observaciones, adicionales, cedula
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
        [
          plan,
          camping,
          unidad,
          fechaInicioNorm,
          fechaFinNorm,
          total,
          abono,
          saldo,
          nombre,
          telefono,
          email,
          estado || 2, 
          referencia,
          createdAt,
          observaciones ? String(observaciones).trim() : null,
          adicionales ? JSON.stringify(adicionales) : null,
          cedula ? String(cedula).trim() : null
        ]
      );
      await guardarHoraSalida(req.body.plan, referencia);

      res.json({ success: true, referencia });
    } catch (error: any) {
      console.error("Manual Reservation Error:", error);
      res.status(500).json({ success: false, error: error.message });
    }
  });

  // Customer reservation endpoint with plan block and unit availability validation
  app.post("/api/crear-reserva.php", async (req, res) => {
    const { plan, camping, unidad, fecha_inicio, fecha_fin, adicionales, total, nombre, telefono, email, cedula, autoAsignada, observaciones, discountCode, horaLlegada } = req.body;
    
    if (!plan || !camping || !unidad || !fecha_inicio || !fecha_fin || !nombre || !telefono || !email) {
      return res.status(400).json({ success: false, error: "Datos incompletos" });
    }

    try {
      // A manually selected unit must be public. Units selected by the
      // automatic allocator may be hidden in the admin panel, but must still
      // belong to a configured camping type.
      const publicCampings = JSON.parse(fs.readFileSync(campingsFile, "utf-8"));
      const requestedCamping = publicCampings.find((c: any) => c.name === unidad);
      const unitsInType = requestedCamping
        ? publicCampings.filter((c: any) => c.typeId === requestedCamping.typeId)
        : [];
      const isValidAutomaticAssignment =
        Boolean(autoAsignada) && unitsInType.length > 1;
      if (
        !requestedCamping ||
        (requestedCamping.visible === false && !isValidAutomaticAssignment)
      ) {
        return res.status(400).json({
          success: false,
          error: "Esta unidad no está disponible para reservas públicas.",
        });
      }

      // Check if the specific unit is already taken for these dates
      const startOnly = fecha_inicio.substring(0, 10);
      const endOnly = fecha_fin.substring(0, 10);

      const existingBooking = await pool.query(
        `SELECT id FROM reservas 
         WHERE unidad = $1 AND estado != 3 
         AND LEFT(fecha_inicio::text, 10) < $2 
         AND LEFT(fecha_fin::text, 10) > $3`,
        [unidad, endOnly, startOnly]
      );

      if (existingBooking.rows.length > 0) {
        return res.status(400).json({ 
          success: false, 
          error: "Esta unidad ya se encuentra reservada o bloqueada para las fechas seleccionadas." 
        });
      }

      // Check for unit blocks (compare against reservation dates, not current time)
      const ubFile = path.join(process.env.DATA_DIR || "/home/u211298421/data/api", "unit-blocks.json");
      if (fs.existsSync(ubFile)) {
        try {
          const ub = JSON.parse(fs.readFileSync(ubFile, "utf-8"));
          const bookingStart = new Date(fecha_inicio.includes('T') ? fecha_inicio : fecha_inicio + 'T12:00:00');
          const bookingEnd = new Date(fecha_fin.includes('T') ? fecha_fin : fecha_fin + 'T12:00:00');
          const isUnitDisabled = ub.some((block: any) => {
            if (block.unitName !== unidad) return false;
            if (!block.fechaInicio && !block.fechaFin) return true;
            const blockStart = block.fechaInicio ? new Date(block.fechaInicio) : new Date(0);
            const blockEnd = block.fechaFin ? new Date(block.fechaFin) : new Date(9999, 11, 31);
            return bookingStart <= blockEnd && bookingEnd >= blockStart;
          });
          if (isUnitDisabled) {
            return res.status(400).json({ success: false, error: "Esta unidad se encuentra inhabilitada para las fechas seleccionadas." });
          }
        } catch {}
      }

      // Check for plan blocks
      const planBlocksFile = path.join(process.env.DATA_DIR || "/home/u211298421/data/api", "plan-blocks.json");
      let planBlocks: any[] = [];
      if (fs.existsSync(planBlocksFile)) {
        try {
          planBlocks = JSON.parse(fs.readFileSync(planBlocksFile, "utf-8"));
        } catch {
          planBlocks = [];
        }
      }

      // Map camping name to typeId (dynamic from campings.json)
      let campingTypeMap: Record<string, number> = { "Aura VIP": 1, "Aura": 1, "Árbol": 2, "Nido": 3 };
      try {
        const campingsData: any[] = JSON.parse(fs.readFileSync(campingsFile, "utf-8"));
        campingsData.forEach((c: any) => {
          const fw = c.name.split(' ')[0];
          if (fw && !campingTypeMap[fw]) campingTypeMap[fw] = c.typeId;
        });
      } catch {}
      const typeId = campingTypeMap[camping] || 0;

      // Get planId from dynamic plans
      const plansFile = path.join(process.env.DATA_DIR || "/home/u211298421/data/api", "plans.json");
      let dynamicPlans: any[] = [];
      try {
        dynamicPlans = JSON.parse(fs.readFileSync(plansFile, "utf-8"));
      } catch {
        dynamicPlans = [];
      }
      const matchedPlan = dynamicPlans.find((p: any) => p.nombre === plan);
      const planId = matchedPlan?.id || "";

      // Revalidar el código en el servidor para que una promoción no pueda
      // aplicarse fuera de sus fechas, días o duración mediante un payload manual.
      if (discountCode) {
        const discountCodesData: any[] = JSON.parse(fs.readFileSync(discountCodesFile, "utf-8"));
        const foundDiscount = discountCodesData.find(
          (d: any) => d.codigo?.toUpperCase() === String(discountCode).trim().toUpperCase(),
        );
        if (!foundDiscount || !foundDiscount.activo) {
          return res.status(400).json({ success: false, error: "El código de descuento ya no es válido." });
        }
        const discountPlanOk =
          !foundDiscount.planIds?.length || foundDiscount.planIds.includes(planId);
        const discountCampingOk =
          !foundDiscount.campingTypeIds?.length || foundDiscount.campingTypeIds.includes(typeId);
        if (!discountPlanOk || !discountCampingOk) {
          return res.status(400).json({ success: false, error: "El código de descuento no aplica a esta reserva." });
        }
        const discountDateError = getDiscountDateRuleError(
          foundDiscount,
          fecha_inicio,
          fecha_fin,
        );
        if (discountDateError) {
          return res.status(400).json({ success: false, error: discountDateError });
        }
      }

      // Check if this plan+camping+date is blocked
      if (planId && typeId) {
        const bookingStart = new Date(fecha_inicio + 'T12:00:00');
        const bookingEnd = new Date(fecha_fin + 'T12:00:00');
        
        const isBlocked = planBlocks.some((block: any) => {
          if (block.planId !== planId) return false;
          if (!block.campingIds.includes(typeId)) return false;
          
          const blockStart = new Date(block.fechaInicio + 'T12:00:00');
          const blockEnd = new Date(block.fechaFin + 'T12:00:00');
          
          return bookingStart <= blockEnd && bookingEnd >= blockStart;
        });

        if (isBlocked) {
          return res.status(400).json({ 
            success: false, 
            error: "Este plan no está disponible para el camping y fechas seleccionadas" 
          });
        }
      }

      const referencia = `ONA-${Math.random().toString(36).substr(2, 6).toUpperCase()}`;
      const abono = Math.round(total * 0.5);
      const saldo = total - abono;
      
      // Ajustar a zona horaria de Bogotá (UTC-5)
      const bogotaTime = new Date(new Date().getTime() - (5 * 60 * 60 * 1000));
      const createdAt = bogotaTime.toISOString().replace('T', ' ').substr(0, 19);
      
      const fechaInicioNorm = fecha_inicio.length === 10 ? fecha_inicio + "T12:00:00" : fecha_inicio;
      const fechaFinNorm = fecha_fin.length === 10 ? fecha_fin + "T12:00:00" : fecha_fin;

      await pool.query(
        `INSERT INTO reservas (
          plan, camping, unidad, fecha_inicio, fecha_fin, total, abono, saldo, nombre, telefono, email, estado, referencia, adicionales, created_at, cedula, observaciones, hora_llegada
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)`,
        [
          plan,
          camping,
          unidad,
          fechaInicioNorm,
          fechaFinNorm,
          total,
          abono,
          saldo,
          nombre,
          telefono,
          email,
          1, // PENDIENTE
          referencia,
          adicionales ? JSON.stringify(adicionales) : null,
          createdAt,
          cedula || null,
          observaciones ? String(observaciones).trim() : null,
          horaLlegada ? String(horaLlegada).slice(0, 10) : null
        ]
      );
      await guardarHoraSalida(req.body.plan, referencia);

      res.json({ success: true, referencia });
    } catch (error: any) {
      console.error("Reservation Error:", error);
      res.status(500).json({ success: false, error: error.message });
    }
  });

  // ---- ADMIN_AUTH_V1: login/logout/sesión ----
  const loginAttempts = new Map<string, { n: number; t: number }>();
  const cookieFlags = "; Path=/; HttpOnly; Secure; SameSite=Lax";

  app.post("/api/login.php", async (req, res) => {
    const ip = String(req.ip);
    const now = Date.now();
    const rec = loginAttempts.get(ip);
    if (rec && now - rec.t < 15 * 60 * 1000 && rec.n >= 10) {
      return res.status(429).json({ error: "Demasiados intentos. Intenta más tarde." });
    }
    const fail = () => {
      const r = loginAttempts.get(ip);
      loginAttempts.set(ip, r && now - r.t < 15 * 60 * 1000 ? { n: r.n + 1, t: r.t } : { n: 1, t: now });
    };
    try {
      const { stdout } = await execa("php", [path.join(process.cwd(), "server", "api", "login.php")], {
        input: JSON.stringify(req.body || {}),
        shell: true,
        env: {
          REQUEST_METHOD: "POST",
          CONTENT_TYPE: "application/json",
          REMOTE_ADDR: ip,
          HTTP_USER_AGENT: req.get("user-agent") || "",
        },
      });
      const result = JSON.parse(stdout);
      if (!result?.success || !result.user) {
        fail();
        return res.status(401).json({ error: "Credenciales inválidas" });
      }
      if (result.user.rol !== "admin" && result.user.rol !== "superadmin") {
        return res.status(403).json({ error: "Sin permisos" });
      }
      loginAttempts.delete(ip);
      res.setHeader("Set-Cookie", ADMIN_COOKIE + "=" + issueAdminToken(result.user) +
        cookieFlags + "; Max-Age=" + Math.floor(ADMIN_TTL_MS / 1000));
      res.set("Cache-Control", "no-store");
      return res.json({ success: true, user: result.user });
    } catch (error: any) {
      console.error("Login error:", error?.message);
      return res.status(500).json({ error: "Error de login" });
    }
  });

  app.all("/api/logout.php", (_req, res) => {
    res.setHeader("Set-Cookie", ADMIN_COOKIE + "=" + cookieFlags + "; Max-Age=0");
    res.json({ success: true });
  });

  app.all("/api/check-session.php", (req, res) => {
    const a = readAdmin(req);
    res.set("Cache-Control", "no-store");
    res.json({
      logged_in: !!a,
      user: a ? { id: a.id, email: a.email, rol: a.rol } : null,
    });
  });

  // Middleware to handle .php files
  app.all("/api/*.php", async (req, res) => {
    const relativePath = req.path.replace(/^\/api\//, "");
    const phpFile = path.join(process.cwd(), "server", "api", relativePath);
    
    if (!fs.existsSync(phpFile)) {
      return res.status(404).json({ error: "PHP file not found" });
    }

    try {
      const body = typeof req.body === 'object' ? JSON.stringify(req.body) : (req.body || "");
      
      const { stdout } = await execa("php", [phpFile], {
        input: body,
        shell: true,
        env: {
          REQUEST_METHOD: req.method,
          CONTENT_TYPE: "application/json",
          REMOTE_ADDR: req.ip,
          HTTP_USER_AGENT: req.get('user-agent') || '',
          COOKIE: req.get('cookie') || '', // IMPORTANTE: Pasar las cookies para mantener la sesión PHP
        }
      });
      
      try {
        const jsonResponse = JSON.parse(stdout);
        res.json(jsonResponse);
      } catch (e) {
        res.send(stdout);
      }
    } catch (error: any) {
      console.error("Execution Error:", error);
      res.status(500).json({ error: "PHP execution failed", details: error.message });
    }
  });

  // Admin route protection middleware (ADMIN_AUTH_V1)
  app.use("/admin", (req, res, next) => {
    if (req.path === "/login" || req.path.includes(".")) return next();
    if (!readAdmin(req)) return res.redirect("/admin/login");
    next();
  });

  app.post("/api/bloquear-fecha", async (req, res) => {
    const { unidad, fecha_inicio, fecha_fin } = req.body;

    if (!unidad || !fecha_inicio || !fecha_fin) {
      return res.json({ success: false, error: "Datos incompletos" });
    }

    try {
      const unidades = [];
      if (unidad === 'all' || unidad === 'Todas las unidades') {
        unidades.push("Aura 1", "Aura 2", "Aura 3", "Aura 4", "Árbol 1", "Nido 1");
      } else {
        // Normalizar nombre de unidad si viene solo el nombre del camping
        let normalizedUnidad = unidad;
        if (unidad === "Aura") normalizedUnidad = "Aura 1";
        if (unidad === "Árbol") normalizedUnidad = "Árbol 1";
        if (unidad === "Nido") normalizedUnidad = "Nido 1";
        unidades.push(normalizedUnidad);
      }

      for (const u of unidades) {
        const camping = u.split(' ')[0];
        const referencia = `BLOCK-${Math.random().toString(36).substr(2, 6).toUpperCase()}`;
        
        // Asegurar que las fechas se guarden con el sufijo T12:00:00 si no lo tienen
        const start = fecha_inicio.includes('T') ? fecha_inicio : `${fecha_inicio}T12:00:00`;
        const end = fecha_fin.includes('T') ? fecha_fin : `${fecha_fin}T12:00:00`;

        // Ajustar a zona horaria de Bogotá (UTC-5)
        const bogotaTime = new Date(new Date().getTime() - (5 * 60 * 60 * 1000));
        const createdAt = bogotaTime.toISOString().replace('T', ' ').substr(0, 19);

        await pool.query(
          `INSERT INTO reservas (
            plan, camping, unidad, fecha_inicio, fecha_fin, total, abono, saldo, nombre, telefono, email, estado, referencia, created_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
          [
            'BLOQUEO ADMIN',
            camping,
            u,
            start,
            end,
            0, 0, 0,
            'ADMINISTRADOR',
            '0000000000',
            'admin@onaxperience.com',
            2, // CONFIRMADO
            referencia,
            createdAt
          ]
        );
      }

      res.json({ success: true });
    } catch (error: any) {
      console.error("Database Error:", error);
      res.json({ success: false, error: error.message });
    }
  });

  app.post("/api/bookings", async (req, res) => {
    try {
      const parsed = insertBookingSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ message: "Invalid booking data" });
      }
      const booking = await storage.createBooking(parsed.data);
      res.json(booking);
    } catch (error) {
      res.status(500).json({ message: "Failed to create booking" });
    }
  });

  // Campings Management
  const campingsFile = path.join(process.env.DATA_DIR || "/home/u211298421/data/api", "campings.json");
  
  app.get("/api/campings", (req, res) => {
    try {
      if (!fs.existsSync(campingsFile)) fs.writeFileSync(campingsFile, JSON.stringify([]));
      const data = JSON.parse(fs.readFileSync(campingsFile, "utf-8")).map((camping: any) => ({
        ...camping,
        visible: camping.visible !== false,
      }));
      res.json(data);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Serve media files from PostgreSQL (persists across deploys)
  app.get("/api/media/:id", async (req, res) => {
    try {
      const result = await pool.query("SELECT data, mime_type FROM media_files WHERE id = $1", [parseInt(req.params.id)]);
      if (result.rows.length === 0) return res.status(404).send("Not found");
      const { data, mime_type } = result.rows[0];
      const base64 = data.includes(",") ? data.split(",")[1] : data;
      const buffer = Buffer.from(base64, "base64");
      res.setHeader("Content-Type", mime_type);
      res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      res.send(buffer);
    } catch (error: any) {
      res.status(500).send(error.message);
    }
  });

  app.post("/api/upload-camping-image", uploadMedia.single("image"), async (req, res) => {
    try {
      const file = (req as any).file;
      if (!file) return res.status(400).json({ success: false, error: "No file uploaded" });
      const filePath = path.join(process.cwd(), "public", "uploads", file.filename);
      const fileBuffer = fs.readFileSync(filePath);
      const base64 = fileBuffer.toString("base64");
      const dataUri = `data:${file.mimetype};base64,${base64}`;
      try { fs.unlinkSync(filePath); } catch {}
      const result = await pool.query(
        "INSERT INTO media_files (data, mime_type) VALUES ($1, $2) RETURNING id",
        [dataUri, file.mimetype]
      );
      res.json({ success: true, url: `/api/media/${result.rows[0].id}`, mimeType: file.mimetype });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  // Generic media upload endpoint for plan banners, hero, etc.
  app.post("/api/upload/media", uploadMedia.single("media"), async (req, res) => {
    try {
      const file = (req as any).file;
      if (!file) return res.status(400).json({ success: false, error: "No file uploaded" });
      const filePath = path.join(process.cwd(), "public", "uploads", file.filename);
      const fileBuffer = fs.readFileSync(filePath);
      const base64 = fileBuffer.toString("base64");
      const dataUri = `data:${file.mimetype};base64,${base64}`;
      try { fs.unlinkSync(filePath); } catch {}
      const result = await pool.query(
        "INSERT INTO media_files (data, mime_type) VALUES ($1, $2) RETURNING id",
        [dataUri, file.mimetype]
      );
      res.json({ success: true, url: `/api/media/${result.rows[0].id}`, mimeType: file.mimetype });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  app.post("/api/upload-addon-media", uploadMedia.array("media", 20), async (req, res) => {
    try {
      const files = (req as any).files as any[];
      if (!files || files.length === 0) return res.status(400).json({ success: false, error: "No files uploaded" });
      const results = [];
      for (const file of files) {
        const filePath = path.join(process.cwd(), "public", "uploads", file.filename);
        const fileBuffer = fs.readFileSync(filePath);
        const base64 = fileBuffer.toString("base64");
        const dataUri = `data:${file.mimetype};base64,${base64}`;
        try { fs.unlinkSync(filePath); } catch {}
        const dbResult = await pool.query(
          "INSERT INTO media_files (data, mime_type) VALUES ($1, $2) RETURNING id",
          [dataUri, file.mimetype]
        );
        results.push({
          url: `/api/media/${dbResult.rows[0].id}`,
          type: file.mimetype.startsWith("video/") ? "video" : "image"
        });
      }
      res.json({ success: true, media: results });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  app.post("/api/campings", (req, res) => {
    try {
      const data: any[] = JSON.parse(fs.readFileSync(campingsFile, "utf-8"));
      const maxId = data.reduce((max: number, c: any) => Math.max(max, c.id || 0), 0);
      const newCamping = { id: maxId + 1, rating: 5, images: [], videos: [], features: [], ...req.body, visible: req.body.visible !== false };
      data.push(newCamping);
      fs.writeFileSync(campingsFile, JSON.stringify(data, null, 2));
      res.json({ success: true, camping: newCamping });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  app.put("/api/campings/:id", (req, res) => {
    try {
      const { id } = req.params;
      const updatedCamping = req.body;
      const data = JSON.parse(fs.readFileSync(campingsFile, "utf-8"));
      const index = data.findIndex((c: any) => c.id === parseInt(id));
      if (index === -1) return res.status(404).json({ success: false, error: "Camping not found" });
      data[index] = { ...data[index], ...updatedCamping, visible: updatedCamping.visible !== false };
      fs.writeFileSync(campingsFile, JSON.stringify(data, null, 2));
      res.json({ success: true, camping: data[index] });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  app.delete("/api/campings/:id", (req, res) => {
    try {
      const { id } = req.params;
      let data: any[] = JSON.parse(fs.readFileSync(campingsFile, "utf-8"));
      const initial = data.length;
      data = data.filter((c: any) => c.id !== parseInt(id));
      if (data.length === initial) return res.status(404).json({ success: false, error: "Camping not found" });
      fs.writeFileSync(campingsFile, JSON.stringify(data, null, 2));
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  // Discount Codes Management
  const discountCodesFile = path.join(process.env.DATA_DIR || "/home/u211298421/data/api", "discount-codes.json");
  if (!fs.existsSync(discountCodesFile)) fs.writeFileSync(discountCodesFile, JSON.stringify([]));
  const normalizeDiscountDefinition = (input: any, current: any = {}) => {
    const merged = { ...current, ...input };
    const fechaInicio = normalizeDateOnly(merged.fechaInicio);
    const fechaFin = normalizeDateOnly(merged.fechaFin);
    const diasSemana = Array.isArray(merged.diasSemana)
      ? [...new Set(merged.diasSemana.map((day: unknown) => Number(day)).filter((day: number) => day >= 0 && day <= 6))]
      : [];
    const duracionDias = merged.duracionDias ? Number(merged.duracionDias) : null;
    return {
      ...merged,
      codigo: String(merged.codigo || "").trim().toUpperCase(),
      planIds: Array.isArray(merged.planIds) ? merged.planIds : [],
      campingTypeIds: Array.isArray(merged.campingTypeIds) ? merged.campingTypeIds : [],
      diasSemana,
      fechaInicio,
      fechaFin,
      duracionDias: Number.isFinite(duracionDias) && duracionDias > 0 ? Math.floor(duracionDias) : null,
    };
  };
  const validateDiscountDefinition = (discount: any) => {
    if (!discount.codigo) return "El código es obligatorio.";
    if (!Number.isFinite(Number(discount.valor)) || Number(discount.valor) <= 0) {
      return "El valor del descuento debe ser mayor que cero.";
    }
    if (discount.tipo === "porcentaje" && Number(discount.valor) > 100) {
      return "El porcentaje no puede ser mayor al 100%.";
    }
    if (discount.fechaInicio && discount.fechaFin && discount.fechaFin < discount.fechaInicio) {
      return "La fecha fin no puede ser anterior a la fecha de inicio.";
    }
    return null;
  };

  app.get("/api/discount-codes", (req, res) => {
    try {
      const data = JSON.parse(fs.readFileSync(discountCodesFile, "utf-8"));
      res.json(data);
    } catch (error: any) { res.status(500).json({ error: error.message }); }
  });

  app.post("/api/discount-codes", (req, res) => {
    try {
      const data: any[] = JSON.parse(fs.readFileSync(discountCodesFile, "utf-8"));
      const newCode = {
        id: `dc_${Date.now()}`,
        activo: true,
        planIds: [],
        campingTypeIds: [],
        diasSemana: [],
        fechaInicio: null,
        fechaFin: null,
        duracionDias: null,
        ...normalizeDiscountDefinition(req.body),
      };
      const validationError = validateDiscountDefinition(newCode);
      if (validationError) return res.status(400).json({ success: false, error: validationError });
      if (data.some((d: any) => d.codigo?.toUpperCase() === newCode.codigo)) {
        return res.status(400).json({ success: false, error: "Ya existe un código con ese nombre" });
      }
      data.push(newCode);
      fs.writeFileSync(discountCodesFile, JSON.stringify(data, null, 2));
      res.json({ success: true, code: newCode });
    } catch (error: any) { res.status(500).json({ success: false, error: error.message }); }
  });

  app.put("/api/discount-codes/:id", (req, res) => {
    try {
      const data: any[] = JSON.parse(fs.readFileSync(discountCodesFile, "utf-8"));
      const index = data.findIndex((d: any) => d.id === req.params.id);
      if (index === -1) return res.status(404).json({ success: false, error: "Código no encontrado" });
      const updatedCode = normalizeDiscountDefinition(req.body, data[index]);
      const validationError = validateDiscountDefinition(updatedCode);
      if (validationError) return res.status(400).json({ success: false, error: validationError });
      if (data.some((d: any, i: number) => i !== index && d.codigo?.toUpperCase() === updatedCode.codigo)) {
        return res.status(400).json({ success: false, error: "Ya existe un código con ese nombre" });
      }
      data[index] = updatedCode;
      fs.writeFileSync(discountCodesFile, JSON.stringify(data, null, 2));
      res.json({ success: true, code: data[index] });
    } catch (error: any) { res.status(500).json({ success: false, error: error.message }); }
  });

  app.delete("/api/discount-codes/:id", (req, res) => {
    try {
      let data: any[] = JSON.parse(fs.readFileSync(discountCodesFile, "utf-8"));
      const initial = data.length;
      data = data.filter((d: any) => d.id !== req.params.id);
      if (data.length === initial) return res.status(404).json({ success: false, error: "Código no encontrado" });
      fs.writeFileSync(discountCodesFile, JSON.stringify(data, null, 2));
      res.json({ success: true });
    } catch (error: any) { res.status(500).json({ success: false, error: error.message }); }
  });

  app.post("/api/validate-discount", (req, res) => {
    try {
      const { codigo, planId, campingTypeId, fecha_inicio, fecha_fin } = req.body;
      const data: any[] = JSON.parse(fs.readFileSync(discountCodesFile, "utf-8"));
      const plansData: any[] = JSON.parse(fs.readFileSync(path.join(process.env.DATA_DIR || "/home/u211298421/data/api", "plans.json"), "utf-8"));
      const campingsData: any[] = JSON.parse(fs.readFileSync(campingsFile, "utf-8"));

      const found = data.find((d: any) => d.codigo.toUpperCase() === (codigo || "").toUpperCase());
      if (!found) return res.json({ valid: false, mensaje: "Código de descuento no válido." });
      if (!found.activo) return res.json({ valid: false, mensaje: "Este código ya no está activo." });

      const planOk = !found.planIds || found.planIds.length === 0 || found.planIds.includes(planId);
      const campingOk = !found.campingTypeIds || found.campingTypeIds.length === 0 || found.campingTypeIds.includes(campingTypeId);

      if (!planOk || !campingOk) {
        const validPlanNames = found.planIds?.length
          ? found.planIds.map((pid: string) => plansData.find((p: any) => p.id === pid)?.nombre || pid).join(", ")
          : "todos los planes";
        const validCampingNames = found.campingTypeIds?.length
          ? [...new Set(campingsData.filter((c: any) => found.campingTypeIds.includes(c.typeId)).map((c: any) => c.name.split(' ')[0]))].join(", ")
          : "todos los campings";
        return res.json({
          valid: false,
          mensaje: `Este código es válido para: ${validPlanNames}${found.campingTypeIds?.length ? ` en ${validCampingNames}` : ""}.`
        });
      }

      const dateRuleError = getDiscountDateRuleError(found, fecha_inicio, fecha_fin);
      if (dateRuleError) return res.json({ valid: false, mensaje: dateRuleError });

      res.json({
        valid: true,
        descuento: {
          tipo: found.tipo,
          valor: found.valor,
          codigo: found.codigo,
          fechaInicio: found.fechaInicio || null,
          fechaFin: found.fechaFin || null,
          diasSemana: found.diasSemana || [],
          duracionDias: found.duracionDias || null,
        },
      });
    } catch (error: any) { res.status(500).json({ valid: false, mensaje: error.message }); }
  });

  // Addons Management
  const addonsFile = path.join(process.env.DATA_DIR || "/home/u211298421/data/api", "addons.json");

  app.get("/api/addons", (req, res) => {
    try {
      if (!fs.existsSync(addonsFile)) fs.writeFileSync(addonsFile, JSON.stringify([]));
      const data = JSON.parse(fs.readFileSync(addonsFile, "utf-8"));
      res.json(data);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/addons", (req, res) => {
    try {
      const newAddon = { ...req.body, id: `addon_${Date.now()}` };
      const data = JSON.parse(fs.readFileSync(addonsFile, "utf-8"));
      data.push(newAddon);
      fs.writeFileSync(addonsFile, JSON.stringify(data, null, 2));
      res.json({ success: true, addon: newAddon });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  app.put("/api/addons/:id", (req, res) => {
    try {
      const { id } = req.params;
      const updatedAddon = req.body;
      const data = JSON.parse(fs.readFileSync(addonsFile, "utf-8"));
      const index = data.findIndex((a: any) => a.id === id);
      if (index === -1) return res.status(404).json({ success: false, error: "Addon not found" });
      data[index] = { ...data[index], ...updatedAddon };
      fs.writeFileSync(addonsFile, JSON.stringify(data, null, 2));
      res.json({ success: true, addon: data[index] });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  app.delete("/api/addons/:id", (req, res) => {
    try {
      const { id } = req.params;
      let data = JSON.parse(fs.readFileSync(addonsFile, "utf-8"));
      data = data.filter((a: any) => a.id !== id);
      fs.writeFileSync(addonsFile, JSON.stringify(data, null, 2));
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  // Settings (hero media, etc.)
  const settingsFile = path.join(process.env.DATA_DIR || "/home/u211298421/data/api", "settings.json");
  app.get("/api/settings", (req, res) => {
    try {
      if (!fs.existsSync(settingsFile)) fs.writeFileSync(settingsFile, JSON.stringify({ heroMedia: { type: "image", url: "" } }));
      res.json(JSON.parse(fs.readFileSync(settingsFile, "utf-8")));
    } catch (error: any) { res.status(500).json({ error: error.message }); }
  });
  app.put("/api/settings", (req, res) => {
    try {
      const current = fs.existsSync(settingsFile) ? JSON.parse(fs.readFileSync(settingsFile, "utf-8")) : {};
      const updated = { ...current, ...req.body };
      fs.writeFileSync(settingsFile, JSON.stringify(updated, null, 2));
      res.json({ success: true, settings: updated });
    } catch (error: any) { res.status(500).json({ success: false, error: error.message }); }
  });

  // Tarifas por día
  const tarifasFile = path.join(process.env.DATA_DIR || "/home/u211298421/data/api", "tarifas.json");
  const defaultTarifas = { entreSemana: 0, viernesODomingo: 0, sabadoFestivo: 0, diasFestivos: [], fechasEspeciales: [] };
  app.get("/api/tarifas", (req, res) => {
    try {
      if (!fs.existsSync(tarifasFile)) fs.writeFileSync(tarifasFile, JSON.stringify(defaultTarifas));
      res.json(JSON.parse(fs.readFileSync(tarifasFile, "utf-8")));
    } catch (error: any) { res.status(500).json({ error: error.message }); }
  });
  app.put("/api/tarifas", (req, res) => {
    try {
      fs.writeFileSync(tarifasFile, JSON.stringify(req.body, null, 2));
      res.json({ success: true });
    } catch (error: any) { res.status(500).json({ success: false, error: error.message }); }
  });

  app.post("/api/confirmar-pago", upload.single("receipt"), async (req, res) => {
    try {
      const { referencia, total } = req.body;
      const file = req.file;

      if (!referencia) {
        return res.status(400).json({ success: false, error: "Referencia no proporcionada" });
      }

      if (!file) {
        return res.status(400).json({ success: false, error: "Comprobante no subido" });
      }

      const totalAmount = parseFloat(total) || 0;
      if (totalAmount < 0) {
        return res.status(400).json({ success: false, error: "Monto inválido" });
      }

      const existingReserva = await pool.query("SELECT id, estado FROM reservas WHERE referencia = $1", [referencia]);
      if (existingReserva.rows.length === 0) {
        if (file) {
          fs.unlinkSync(path.join(process.cwd(), "public", "uploads", file.filename));
        }
        return res.status(404).json({ success: false, error: "Reserva no encontrada" });
      }

      if (existingReserva.rows[0].estado === 3 || existingReserva.rows[0].estado === 4) {
        if (file) {
          fs.unlinkSync(path.join(process.cwd(), "public", "uploads", file.filename));
        }
        return res.status(400).json({ success: false, error: "Esta reserva ya está cancelada o completada" });
      }

      const receiptPath = `/uploads/${file.filename}`;
      const result = await pool.query(
        `UPDATE reservas SET estado = 2, abono = $1, saldo = total - $2, comprobante = $3 WHERE referencia = $4`,
        [totalAmount, totalAmount, receiptPath, referencia]
      );
      
      if (result.rowCount === 0) {
        return res.status(404).json({ success: false, error: "No se pudo actualizar la reserva" });
      }

      res.json({ success: true, message: "Pago confirmado correctamente", receiptPath });
    } catch (error: any) {
      console.error("Error confirming payment:", error);
      res.status(500).json({ success: false, error: error.message });
    }
  });

  // ============ Plan Blocks API ============
  const planBlocksFile = path.join(process.env.DATA_DIR || "/home/u211298421/data/api", "plan-blocks.json");

  const ensurePlanBlocksFile = () => {
    if (!fs.existsSync(planBlocksFile)) {
      fs.writeFileSync(planBlocksFile, JSON.stringify([], null, 2));
    }
  };

  const readPlanBlocks = (): any[] => {
    ensurePlanBlocksFile();
    try {
      return JSON.parse(fs.readFileSync(planBlocksFile, "utf-8"));
    } catch {
      return [];
    }
  };

  const writePlanBlocks = (blocks: any[]) => {
    fs.writeFileSync(planBlocksFile, JSON.stringify(blocks, null, 2));
  };

  app.get("/api/plan-blocks", (req, res) => {
    try {
      const blocks = readPlanBlocks();
      res.json(blocks);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/plan-blocks", (req, res) => {
    try {
      const { planId, campingIds, fechaInicio, fechaFin } = req.body;

      if (!planId || !campingIds || !fechaInicio || !fechaFin) {
        return res.status(400).json({ success: false, error: "Datos incompletos" });
      }

      // Normalizar fechas para consistencia
      const normalizedStart = fechaInicio.includes('T') ? fechaInicio : `${fechaInicio}T12:00:00`;
      const normalizedEnd = fechaFin.includes('T') ? fechaFin : `${fechaFin}T12:00:00`;

      if (!Array.isArray(campingIds) || campingIds.length === 0) {
        return res.status(400).json({ success: false, error: "Debe seleccionar al menos un camping" });
      }

      const startDate = new Date(normalizedStart);
      const endDate = new Date(normalizedEnd);
      const today = new Date();
      today.setHours(0, 0, 0, 0);

      if (startDate < today) {
        return res.status(400).json({ success: false, error: "No se permiten fechas pasadas" });
      }

      if (endDate < startDate) {
        return res.status(400).json({ success: false, error: "La fecha fin no puede ser menor que la fecha inicio" });
      }

      const blocks = readPlanBlocks();

      // Check for duplicate
      const isDuplicate = blocks.some((block: any) => 
        block.planId === planId &&
        JSON.stringify(block.campingIds.sort()) === JSON.stringify(campingIds.sort()) &&
        block.fechaInicio === normalizedStart &&
        block.fechaFin === normalizedEnd
      );

      if (isDuplicate) {
        return res.status(400).json({ success: false, error: "Ya existe un bloqueo idéntico" });
      }

      const newBlock = {
        id: Date.now().toString(),
        planId,
        campingIds,
        fechaInicio: normalizedStart,
        fechaFin: normalizedEnd,
        createdAt: new Date().toISOString()
      };

      blocks.push(newBlock);
      writePlanBlocks(blocks);

      res.json({ success: true, block: newBlock });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  app.delete("/api/plan-blocks/:id", (req, res) => {
    try {
      const { id } = req.params;
      let blocks = readPlanBlocks();
      const initialLength = blocks.length;
      
      blocks = blocks.filter((block: any) => block.id !== id);

      if (blocks.length === initialLength) {
        return res.status(404).json({ success: false, error: "Bloqueo no encontrado" });
      }

      writePlanBlocks(blocks);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  // ============ Unit Blocks API ============
  const unitBlocksFile = path.join(process.env.DATA_DIR || "/home/u211298421/data/api", "unit-blocks.json");

  const readUnitBlocks = (): any[] => {
    try {
      if (!fs.existsSync(unitBlocksFile)) {
        fs.writeFileSync(unitBlocksFile, JSON.stringify([], null, 2));
      }
      return JSON.parse(fs.readFileSync(unitBlocksFile, "utf-8"));
    } catch {
      return [];
    }
  };

  const writeUnitBlocks = (blocks: any[]) => {
    fs.writeFileSync(unitBlocksFile, JSON.stringify(blocks, null, 2));
  };

  app.get("/api/unit-blocks", (req, res) => {
    try {
      const blocks = readUnitBlocks();
      res.json(blocks);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.post("/api/unit-blocks", (req, res) => {
    try {
      const { unitName, motivo, fechaInicio, fechaFin } = req.body;

      if (!unitName) {
        return res.status(400).json({ success: false, error: "Falta la unidad" });
      }

      const normalizedStart = fechaInicio ? (fechaInicio.length === 10 ? fechaInicio + "T12:00:00" : fechaInicio) : null;
      const normalizedEnd = fechaFin ? (fechaFin.length === 10 ? fechaFin + "T12:00:00" : fechaFin) : null;

      if (normalizedStart && normalizedEnd && new Date(normalizedStart) > new Date(normalizedEnd)) {
        return res.status(400).json({ success: false, error: "La fecha de inicio debe ser anterior a la fecha de fin" });
      }

      const blocks = readUnitBlocks();

      const isDuplicate = blocks.some((b: any) =>
        b.unitName === unitName &&
        b.fechaInicio === normalizedStart &&
        b.fechaFin === normalizedEnd
      );

      if (isDuplicate) {
        return res.status(400).json({ success: false, error: "Ya existe un bloqueo igual" });
      }

      const bogotaTime = new Date(new Date().getTime() - (5 * 60 * 60 * 1000));
      const newBlock = {
        id: `ub-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`,
        unitName,
        motivo: motivo || "Inhabilitada",
        fechaInicio: normalizedStart,
        fechaFin: normalizedEnd,
        createdAt: bogotaTime.toISOString()
      };

      blocks.push(newBlock);
      writeUnitBlocks(blocks);

      res.json({ success: true, block: newBlock });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  app.delete("/api/unit-blocks/:id", (req, res) => {
    try {
      const { id } = req.params;
      let blocks = readUnitBlocks();
      const initialLength = blocks.length;
      blocks = blocks.filter((b: any) => b.id !== id);

      if (blocks.length === initialLength) {
        return res.status(404).json({ success: false, error: "Bloqueo no encontrado" });
      }

      writeUnitBlocks(blocks);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  // ============ Dynamic Plans API ============
  const plansFile = path.join(process.env.DATA_DIR || "/home/u211298421/data/api", "plans.json");

  const readPlans = (): any[] => {
    try {
      if (!fs.existsSync(plansFile)) {
        return [];
      }
      return JSON.parse(fs.readFileSync(plansFile, "utf-8"));
    } catch {
      return [];
    }
  };

  const writePlans = (plans: any[]) => {
    fs.writeFileSync(plansFile, JSON.stringify(plans, null, 2));
  };

  app.get("/api/plans", (req, res) => {
    try {
      const plans = readPlans();
      res.json(plans);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/api/plans/active", (req, res) => {
    try {
      const plans = readPlans();
      const today = new Date();
      today.setHours(12, 0, 0, 0); // Establecer a mediodía para evitar problemas de zona horaria
      
      const activePlans = plans.filter((plan: any) => {
        if (!plan.estado) return false;
        
        if (plan.tipo === "temporada" && plan.fechaInicio && plan.fechaFin) {
          const start = new Date(plan.fechaInicio + 'T12:00:00');
          const end = new Date(plan.fechaFin + 'T12:00:00');
          if (today < start || today > end) return false;
        }
        
        return true;
      });
      
      res.json(activePlans);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  const cleanArrivalTimes = (t: any): string[] | null =>
    Array.isArray(t)
      ? Array.from(new Set(t.map((x: any) => String(x)).filter((x: string) => /^\d{2}:\d{2}$/.test(x)))).sort()
      : null;

  app.post("/api/plans", (req, res) => {
    try {
      const { nombre, eslogan, descripcion, tipo, icono, color, precios, incluye, fechaInicio, fechaFin, preventa, desactivarOtros, bannerImage, arrivalTimes, checkOutTime } = req.body;

      if (!nombre || !eslogan || !tipo || !precios) {
        return res.status(400).json({ success: false, error: "Datos incompletos" });
      }

      if (!precios["1"] || !precios["2"] || !precios["3"]) {
        return res.status(400).json({ success: false, error: "Debe definir precios para todos los tipos de camping" });
      }

      if (tipo === "temporada") {
        if (!fechaInicio || !fechaFin) {
          return res.status(400).json({ success: false, error: "Los planes de temporada requieren fechas de inicio y fin" });
        }
        
        // Asegurar formato T12:00:00 para consistencia
        const normalizedStart = fechaInicio.includes('T') ? fechaInicio : `${fechaInicio}T12:00:00`;
        const normalizedEnd = fechaFin.includes('T') ? fechaFin : `${fechaFin}T12:00:00`;

        const start = new Date(normalizedStart);
        const end = new Date(normalizedEnd);
        const diffDays = Math.ceil((end.getTime() - start.getTime()) / (1000 * 60 * 60 * 24));
        
        if (diffDays > 62) {
          return res.status(400).json({ success: false, error: "Los planes de temporada no pueden durar más de 2 meses" });
        }
        
        if (end < start) {
          return res.status(400).json({ success: false, error: "La fecha fin no puede ser anterior a la fecha inicio" });
        }
      }

      const plans = readPlans();
      
      const newId = nombre.toLowerCase()
        .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
        .replace(/[^a-z0-9]+/g, "_")
        .replace(/^_|_$/g, "");

      const existingById = plans.find((p: any) => p.id === newId);
      if (existingById) {
        return res.status(400).json({ success: false, error: "Ya existe un plan con ese nombre" });
      }

      if (desactivarOtros) {
        plans.forEach((p: any) => { p.estado = false; });
      }

      const newPlan = {
        id: newId,
        nombre,
        eslogan,
        descripcion: descripcion || "",
        tipo,
        icono: icono || "Sparkles",
        color: color || "#8B5A2B",
        estado: true,
        preventa: preventa || false,
        fechaInicio: tipo === "temporada" ? fechaInicio : null,
        fechaFin: tipo === "temporada" ? fechaFin : null,
        precios,
        incluye: incluye || [],
        arrivalTimes: cleanArrivalTimes(arrivalTimes) || [],
        checkOutTime: /^\d{2}:\d{2}$/.test(checkOutTime || "") ? checkOutTime : "",
        bannerImage: bannerImage || null,
        createdAt: new Date().toISOString()
      };

      plans.push(newPlan);
      writePlans(plans);

      res.json({ success: true, plan: newPlan });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  app.put("/api/plans/:id", (req, res) => {
    try {
      const { id } = req.params;
      const { nombre, eslogan, descripcion, tipo, icono, color, precios, incluye, fechaInicio, fechaFin, preventa, estado, desactivarOtros, bannerImage, arrivalTimes, checkOutTime } = req.body;

      const plans = readPlans();
      const planIndex = plans.findIndex((p: any) => p.id === id);

      if (planIndex === -1) {
        return res.status(404).json({ success: false, error: "Plan no encontrado" });
      }

      if (precios && (!precios["1"] || !precios["2"] || !precios["3"])) {
        return res.status(400).json({ success: false, error: "Debe definir precios para todos los tipos de camping" });
      }

      const planTipo = tipo || plans[planIndex].tipo;
      
      if (planTipo === "temporada") {
        const startDate = fechaInicio || plans[planIndex].fechaInicio;
        const endDate = fechaFin || plans[planIndex].fechaFin;
        
        if (!startDate || !endDate) {
          return res.status(400).json({ success: false, error: "Los planes de temporada requieren fechas" });
        }
        
        const start = new Date(startDate);
        const end = new Date(endDate);
        const diffDays = Math.ceil((end.getTime() - start.getTime()) / (1000 * 60 * 60 * 24));
        
        if (diffDays > 62) {
          return res.status(400).json({ success: false, error: "Los planes de temporada no pueden durar más de 2 meses" });
        }
      }

      if (desactivarOtros && estado !== false) {
        plans.forEach((p: any, idx: number) => {
          if (idx !== planIndex) p.estado = false;
        });
      }

      const updatedPlan = {
        ...plans[planIndex],
        nombre: nombre ?? plans[planIndex].nombre,
        eslogan: eslogan ?? plans[planIndex].eslogan,
        descripcion: descripcion ?? plans[planIndex].descripcion,
        tipo: tipo ?? plans[planIndex].tipo,
        icono: icono ?? plans[planIndex].icono,
        color: color ?? plans[planIndex].color,
        estado: estado ?? plans[planIndex].estado,
        preventa: preventa ?? plans[planIndex].preventa,
        fechaInicio: tipo === "temporada" ? (fechaInicio ?? plans[planIndex].fechaInicio) : null,
        fechaFin: tipo === "temporada" ? (fechaFin ?? plans[planIndex].fechaFin) : null,
        precios: precios ?? plans[planIndex].precios,
        incluye: incluye ?? plans[planIndex].incluye,
        arrivalTimes: cleanArrivalTimes(arrivalTimes) ?? (plans[planIndex].arrivalTimes || []),
        checkOutTime: checkOutTime === undefined ? (plans[planIndex].checkOutTime || "") : (/^\d{2}:\d{2}$/.test(checkOutTime || "") ? checkOutTime : ""),
        bannerImage: bannerImage !== undefined ? bannerImage : (plans[planIndex].bannerImage || null),
        updatedAt: new Date().toISOString()
      };

      plans[planIndex] = updatedPlan;
      writePlans(plans);

      res.json({ success: true, plan: updatedPlan });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  app.patch("/api/plans/:id/toggle", (req, res) => {
    try {
      const { id } = req.params;
      const { desactivarOtros } = req.body;

      const plans = readPlans();
      const planIndex = plans.findIndex((p: any) => p.id === id);

      if (planIndex === -1) {
        return res.status(404).json({ success: false, error: "Plan no encontrado" });
      }

      const newState = !plans[planIndex].estado;

      if (newState && desactivarOtros) {
        plans.forEach((p: any, idx: number) => {
          if (idx !== planIndex) p.estado = false;
        });
      }

      plans[planIndex].estado = newState;
      writePlans(plans);

      res.json({ success: true, plan: plans[planIndex] });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  app.delete("/api/plans/:id", (req, res) => {
    try {
      const { id } = req.params;
      let plans = readPlans();
      const initialLength = plans.length;
      
      plans = plans.filter((plan: any) => plan.id !== id);

      if (plans.length === initialLength) {
        return res.status(404).json({ success: false, error: "Plan no encontrado" });
      }

      writePlans(plans);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  return httpServer;
}
