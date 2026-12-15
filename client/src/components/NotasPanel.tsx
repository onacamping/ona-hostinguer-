import { useCallback, useEffect, useState } from "react";
import { StickyNote, Check, Trash2, ExternalLink } from "lucide-react";
import { Button } from "@/components/ui/button";

export type Nota = {
  id: number;
  texto: string;
  autor: string;
  seccion: string;
  referencia: string | null;
  resuelta: boolean;
  fecha: string;
};

const SECCIONES: Record<string, string> = {
  general: "General",
  reservas: "Reservas",
  planes: "Planes",
  campings: "Campings",
  addons: "Adicionales",
  descuentos: "Descuentos",
  bloqueos: "Bloqueos",
  "plan-blocks": "Restricciones",
  "unit-blocks": "Inhabilitar",
  inicio: "Inicio",
  tarifas: "Tarifas",
};

const EVENTO = "ona-notas-changed";
const AUTOR_KEY = "ona_nota_autor";

function leerAutor(): string {
  try { return localStorage.getItem(AUTOR_KEY) || ""; } catch { return ""; }
}
function guardarAutor(v: string) {
  try { localStorage.setItem(AUTOR_KEY, v); } catch { /* ignorar */ }
}
function avisar() {
  window.dispatchEvent(new Event(EVENTO));
}

async function crearNota(n: { texto: string; autor: string; seccion: string; referencia: string | null }): Promise<string> {
  try {
    const r = await fetch("/api/notas", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(n),
    });
    if (!r.ok) {
      const d = await r.json().catch(() => ({}));
      return d.error || "No se pudo guardar la nota.";
    }
    avisar();
    return "";
  } catch {
    return "No se pudo guardar la nota.";
  }
}

async function marcarNota(id: number, resuelta: boolean) {
  try {
    await fetch("/api/notas/" + id, {
      method: "PATCH",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ resuelta }),
    });
  } catch { /* ignorar */ }
  avisar();
}

async function borrarNota(id: number) {
  if (!window.confirm("¿Borrar esta nota?")) return;
  try {
    await fetch("/api/notas/" + id, { method: "DELETE", credentials: "same-origin" });
  } catch { /* ignorar */ }
  avisar();
}

function useNotas() {
  const [notas, setNotas] = useState<Nota[]>([]);
  const [error, setError] = useState("");
  const [cargando, setCargando] = useState(true);

  const recargar = useCallback(async () => {
    try {
      const r = await fetch("/api/notas", { credentials: "same-origin", cache: "no-store" });
      if (r.status === 401) {
        setError("Tu sesión expiró. Vuelve a iniciar sesión.");
        setNotas([]);
        return;
      }
      if (!r.ok) throw new Error("fallo");
      const d = await r.json();
      setNotas(Array.isArray(d) ? d : []);
      setError("");
    } catch {
      setError("No se pudieron cargar las notas.");
    } finally {
      setCargando(false);
    }
  }, []);

  useEffect(() => {
    recargar();
    const h = () => { recargar(); };
    window.addEventListener(EVENTO, h);
    return () => window.removeEventListener(EVENTO, h);
  }, [recargar]);

  return { notas, error, cargando };
}

function Formulario({
  seccion,
  referencia,
  elegirDestino,
}: {
  seccion?: string;
  referencia?: string;
  elegirDestino?: boolean;
}) {
  const [autor, setAutor] = useState(leerAutor());
  const [texto, setTexto] = useState("");
  const [dest, setDest] = useState(seccion || "general");
  const [ref, setRef] = useState("");
  const [msg, setMsg] = useState("");
  const [guardando, setGuardando] = useState(false);

  const guardar = async () => {
    if (!autor.trim()) { setMsg("Escribe tu nombre."); return; }
    if (!texto.trim()) { setMsg("Escribe la nota."); return; }
    const refFinal = referencia || (elegirDestino ? ref.trim() : "");
    setGuardando(true);
    const err = await crearNota({
      texto: texto.trim(),
      autor: autor.trim(),
      seccion: refFinal ? "reservas" : dest,
      referencia: refFinal || null,
    });
    setGuardando(false);
    if (err) { setMsg(err); return; }
    guardarAutor(autor.trim());
    setTexto("");
    setMsg("");
  };

  const campo = "w-full rounded-xl border border-input bg-background px-3 py-2 text-sm";
  return (
    <div className="grid gap-2 rounded-xl border border-stone-200 bg-stone-50 p-3">
      <input
        className={campo}
        placeholder="Tu nombre (obligatorio)"
        value={autor}
        maxLength={60}
        onChange={(e) => setAutor(e.target.value)}
      />
      {elegirDestino && (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <select className={campo} value={dest} onChange={(e) => setDest(e.target.value)}>
            {Object.keys(SECCIONES).map((k) => (
              <option key={k} value={k}>{SECCIONES[k]}</option>
            ))}
          </select>
          <input
            className={campo}
            placeholder="Referencia de reserva (opcional)"
            value={ref}
            onChange={(e) => setRef(e.target.value)}
          />
        </div>
      )}
      <textarea
        className={campo + " resize-none"}
        rows={3}
        maxLength={2000}
        placeholder="Escribe la nota..."
        value={texto}
        onChange={(e) => setTexto(e.target.value)}
      />
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs text-red-600">{msg}</span>
        <Button type="button" size="sm" onClick={guardar} disabled={guardando}>
          {guardando ? "Guardando..." : "Agregar nota"}
        </Button>
      </div>
    </div>
  );
}

function ItemNota({ n, onGo }: { n: Nota; onGo?: (n: Nota) => void }) {
  const destino = n.referencia ? "Reserva " + n.referencia : SECCIONES[n.seccion] || n.seccion;
  return (
    <div className={"rounded-xl border p-3 text-sm " + (n.resuelta ? "border-stone-200 bg-stone-50 opacity-70" : "border-stone-200 bg-white")}>
      <div className="mb-1 flex flex-wrap items-center justify-between gap-2 text-xs text-stone-500">
        <span>
          <b className="text-stone-700">{n.autor}</b> · {n.fecha}
        </span>
        <span className="rounded-full bg-stone-100 px-2 py-0.5 font-medium text-stone-600">{destino}</span>
      </div>
      <p className="whitespace-pre-wrap break-words text-stone-800">{n.texto}</p>
      <div className="mt-2 flex flex-wrap gap-2">
        {onGo && (
          <Button type="button" size="sm" variant="outline" onClick={() => onGo(n)}>
            <ExternalLink className="mr-1 h-3 w-3" /> Ir al lugar
          </Button>
        )}
        <Button type="button" size="sm" variant="outline" onClick={() => marcarNota(n.id, !n.resuelta)}>
          <Check className="mr-1 h-3 w-3" /> {n.resuelta ? "Reabrir" : "Resolver"}
        </Button>
        <Button type="button" size="sm" variant="outline" onClick={() => borrarNota(n.id)}>
          <Trash2 className="mr-1 h-3 w-3" /> Borrar
        </Button>
      </div>
    </div>
  );
}

function Lista({ notas, onGo, vacio }: { notas: Nota[]; onGo?: (n: Nota) => void; vacio: string }) {
  if (notas.length === 0) return <p className="py-3 text-center text-sm text-stone-400">{vacio}</p>;
  return (
    <div className="grid gap-2">
      {notas.map((n) => (
        <ItemNota key={n.id} n={n} onGo={onGo} />
      ))}
    </div>
  );
}

// Pestaña "Notas": todas las notas + crear desde aquí
export function NotasPanel({ onGo }: { onGo?: (n: Nota) => void }) {
  const { notas, error, cargando } = useNotas();
  const [fSeccion, setFSeccion] = useState("all");
  const [fEstado, setFEstado] = useState("abiertas");

  const visibles = notas.filter((n) => {
    if (fSeccion !== "all" && n.seccion !== fSeccion) return false;
    if (fEstado === "abiertas" && n.resuelta) return false;
    if (fEstado === "resueltas" && !n.resuelta) return false;
    return true;
  });
  const campo = "rounded-xl border border-input bg-background px-3 py-2 text-sm";

  return (
    <div className="rounded-3xl border border-stone-200 bg-white p-6 shadow-sm">
      <h2 className="mb-1 flex items-center gap-2 font-serif text-2xl">
        <StickyNote className="h-5 w-5" /> Notas
      </h2>
      <p className="mb-4 text-sm text-stone-500">Notas internas del equipo. Todos los que entran al panel pueden leerlas y escribir.</p>
      <Formulario elegirDestino />
      <div className="my-4 flex flex-wrap gap-2">
        <select className={campo} value={fSeccion} onChange={(e) => setFSeccion(e.target.value)}>
          <option value="all">Todas las secciones</option>
          {Object.keys(SECCIONES).map((k) => (
            <option key={k} value={k}>{SECCIONES[k]}</option>
          ))}
        </select>
        <select className={campo} value={fEstado} onChange={(e) => setFEstado(e.target.value)}>
          <option value="abiertas">Abiertas</option>
          <option value="resueltas">Resueltas</option>
          <option value="todas">Todas</option>
        </select>
      </div>
      {error && <p className="mb-2 text-sm text-red-600">{error}</p>}
      {cargando ? <p className="text-sm text-stone-400">Cargando...</p> : <Lista notas={visibles} onGo={onGo} vacio="No hay notas con estos filtros." />}
    </div>
  );
}

// Barra de notas dentro de cada pestaña
export function NotasSeccionBar({ seccion, onGo }: { seccion: string; onGo?: (n: Nota) => void }) {
  const { notas, error } = useNotas();
  const [abierto, setAbierto] = useState(false);
  const etiqueta = SECCIONES[seccion];
  if (!etiqueta) return null;
  const delas = notas.filter((n) => n.seccion === seccion);
  const abiertas = delas.filter((n) => !n.resuelta).length;
  return (
    <div className="mb-4">
      <Button type="button" size="sm" variant="outline" onClick={() => setAbierto(!abierto)}>
        <StickyNote className="mr-2 h-4 w-4" /> Notas de {etiqueta} ({abiertas})
      </Button>
      {abierto && (
        <div className="mt-3 grid gap-3 rounded-2xl border border-stone-200 bg-white p-4">
          {error && <p className="text-sm text-red-600">{error}</p>}
          <Formulario seccion={seccion} />
          <div className="max-h-72 overflow-y-auto">
            <Lista notas={delas} onGo={onGo} vacio="Aún no hay notas en esta sección." />
          </div>
        </div>
      )}
    </div>
  );
}

// Notas dentro del diálogo de una reserva
export function NotasReserva({ referencia }: { referencia: string }) {
  const { notas, error } = useNotas();
  const [abierto, setAbierto] = useState(false);
  const delas = notas.filter((n) => n.referencia === referencia);
  const abiertas = delas.filter((n) => !n.resuelta).length;
  return (
    <div className="grid gap-2">
      <Button type="button" size="sm" variant="outline" onClick={() => setAbierto(!abierto)}>
        <StickyNote className="mr-2 h-4 w-4" /> Notas de esta reserva ({abiertas})
      </Button>
      {abierto && (
        <div className="grid gap-2">
          {error && <p className="text-sm text-red-600">{error}</p>}
          <Formulario seccion="reservas" referencia={referencia} />
          <div className="max-h-48 overflow-y-auto">
            <Lista notas={delas} vacio="Aún no hay notas en esta reserva." />
          </div>
        </div>
      )}
    </div>
  );
}
