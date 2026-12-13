import { 
    collection, addDoc, onSnapshot, query, where, 
    doc, deleteDoc, updateDoc, getDocs, writeBatch, orderBy, setDoc, increment 
} from "https://www.gstatic.com/firebasejs/10.7.1/firebase-firestore.js";
import { onAuthStateChanged, signOut } from "https://www.gstatic.com/firebasejs/10.7.1/firebase-auth.js";

// --- GUARD DE DOBLE SUBMIT ---
// Previene que el mismo form se envíe múltiples veces mientras espera a Firebase
const _submitting = new Set();
function withSubmitGuard(formId, submitBtn, asyncFn) {
    return async (e) => {
        e.preventDefault();
        if (_submitting.has(formId)) return;
        _submitting.add(formId);
        if (submitBtn) {
            submitBtn.classList.add('btn-loading');
            submitBtn.disabled = true;
        }
        try {
            await asyncFn(e);
        } catch(err) {
            console.error(err);
            window.showToast && window.showToast('Error al guardar. Intentá de nuevo.', 'error');
        } finally {
            _submitting.delete(formId);
            if (submitBtn) {
                submitBtn.classList.remove('btn-loading');
                submitBtn.disabled = false;
            }
        }
    };
}

// --- CONTROL DE ACCESO ---
onAuthStateChanged(window.auth, (user) => {
    if (!user) {
        window.location.href = "login.html";
    }
});

// --- ESTADO LOCAL ---
let boletas = [];
let historial = [];
let empleados = [];
let sucursales = [];
let filtroSucursal = null; // null = pantalla de sucursales | 'ninguna' (sin sucursal) | id de sucursal
let pagosPersonal = []; // historial propio de pagos de personal (no va a Gastos ni al historial semanal)
let valorHoraExtra = 0; // monto de 1 hora extra, general para todos
let proveedores = [];
let ventasDiarias = [];
let currentFilter = 'todos';

// --- UTILIDADES ---
function getFechaOperativa() {
    const ahora = new Date();
    if (ahora.getHours() < 13) {
        ahora.setDate(ahora.getDate() - 1);
    }
    const y = ahora.getFullYear();
    const m = String(ahora.getMonth() + 1).padStart(2, '0');
    const d = String(ahora.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

// Importes como se escriben en Argentina: 100.000 / 100000 / 1.500,50 (también acepta 1500.50)
function leerImporte(texto) {
    const t = String(texto).replace(/[$\s]/g, '');
    // Separadores de miles (grupos de 3) y, al final, hasta 2 decimales con el otro signo
    const m = t.match(/^(\d{1,3}(?:([.,])\d{3})(?:\2\d{3})*|\d+)(?:([.,])(\d{1,2}))?$/);
    if (!m || (m[2] && m[2] === m[3])) return NaN;
    return Number(m[1].replace(/[.,]/g, '') + (m[4] ? '.' + m[4] : ''));
}

function escribirImporte(n) {
    return Number(n).toLocaleString('es-AR', { maximumFractionDigits: 2 });
}

function formatDateForDisplay(isoDate) {
    if (!isoDate) return 'N/A';
    const [y, m, d] = isoDate.split('-');
    return `${d}/${m}/${y}`;
}

// --- INICIALIZACIÓN ---
document.addEventListener('DOMContentLoaded', () => {
    // Fecha actual formateada
    const today = new Date();
    document.getElementById('current-date').innerText = today.toLocaleDateString('es-AR', { 
        weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' 
    });

    // Iniciar escuchas
    setupListeners();

    // Evento para el botón
    const btnCerrar = document.getElementById('btn-cerrar-caja');
    if (btnCerrar) btnCerrar.onclick = handleCerrarCaja;
    document.getElementById('venta-fecha').max = fechaDeHoy();

    // --- NUEVO: HABILITAR ENTER EN CIERRE DE CAJA ---
const inputMonto = document.getElementById('venta-monto');
if (inputMonto) {
    inputMonto.addEventListener('keypress', (e) => {
        if (e.key === 'Enter') {
            handleCerrarCaja();
        }
    });
}
});
// --- ESCUCHAS FIRESTORE ---
function setupListeners() {
    onSnapshot(doc(window.db, "config", "general"), (snap) => {
        valorHoraExtra = snap.exists() ? (snap.data().valorHoraExtra || 0) : 0;
        const label = document.getElementById('label-valor-hora');
        if (label) label.innerText = '$' + valorHoraExtra.toLocaleString('es-AR');
        updateEmpleadosTable();
    });

    onSnapshot(collection(window.db, "empleados"), (snapshot) => {
        empleados = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
        updateEmpleadosTable();
    });

    onSnapshot(query(collection(window.db, "pagos_personal"), orderBy("creadoEn", "desc")), (snapshot) => {
        pagosPersonal = snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
        renderHistorialPersonal();
    });

    onSnapshot(collection(window.db, "sucursales"), (snapshot) => {
        sucursales = snapshot.docs.map(d => ({ id: d.id, ...d.data() }))
            .sort((a, b) => (a.nombre || '').localeCompare(b.nombre || '', 'es'));
        renderSucursalSelect();
        updateEmpleadosTable();
        renderHistorialPersonal();
    });

    onSnapshot(collection(window.db, "proveedores"), (snapshot) => {
        proveedores = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
        updateProveedoresGrid();
    });

    onSnapshot(collection(window.db, "boletas"), (snapshot) => {
        boletas = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
        updateBoletasTable();
        updateDashboard();
    });

    onSnapshot(collection(window.db, "ventas"), (snapshot) => {
        ventasDiarias = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
        updateVentasUI();
    });

    onSnapshot(query(collection(window.db, "historial"), orderBy("fechaCierre", "desc")), (snapshot) => {
        historial = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
        updateHistorialTable();
    });
}

// --- UI HELPERS ---
function showToast(message, type = 'success') {
    const container = document.getElementById('toast-container');
    if (!container) return;
    const toast = document.createElement('div');
    
    const styles = {
        success: { border: 'border-green-500', icon: 'fa-check-circle text-green-500' },
        error:   { border: 'border-red-500',   icon: 'fa-exclamation-circle text-red-400' },
        warning: { border: 'border-yellow-400', icon: 'fa-exclamation-triangle text-yellow-400' },
    };
    const s = styles[type] || styles.success;
    
    toast.className = `toast-msg bg-slate-900 text-white px-6 py-3 rounded-lg shadow-2xl flex items-center gap-3 border-l-4 ${s.border}`;
    toast.innerHTML = `<i class="fas ${s.icon}"></i> <span class="text-sm font-bold">${message}</span>`;
    container.appendChild(toast);
    setTimeout(() => {
        toast.style.opacity = '0';
        toast.style.transition = '0.5s';
        setTimeout(() => toast.remove(), 500);
    }, 3000);
}

function customConfirm({ title, text, okText = 'Confirmar', type = 'blue' }) {
    return new Promise((resolve) => {
        const modal = document.getElementById('modal-confirm');
        const content = document.getElementById('confirm-content');
        const titleEl = document.getElementById('confirm-title');
        const textEl = document.getElementById('confirm-text');
        const btnOk = document.getElementById('btn-confirm-ok');
        const btnCancel = document.getElementById('btn-confirm-cancel');
        const iconEl = document.getElementById('confirm-icon');

        titleEl.innerText = title; 
        textEl.innerText = text; 
        btnOk.innerText = okText;
        
        btnOk.className = type === 'red' 
            ? "flex-1 py-3 px-4 rounded-lg font-bold text-white bg-red-500 hover:bg-red-600 transition"
            : "flex-1 py-3 px-4 rounded-lg font-bold text-white bg-blue-600 hover:bg-blue-700 transition";
            
        iconEl.innerHTML = type === 'red' 
            ? '<i class="fas fa-trash-alt text-2xl text-red-600"></i>'
            : '<i class="fas fa-question text-2xl text-blue-600"></i>';
            
        iconEl.className = `w-16 h-16 rounded-full flex items-center justify-center mx-auto mb-4 ${type === 'red' ? 'bg-red-50' : 'bg-blue-50'}`;

        modal.classList.remove('hidden');
        setTimeout(() => content.classList.add('confirm-animate'), 10);

        function close(res) {
            content.classList.remove('confirm-animate');
            setTimeout(() => { modal.classList.add('hidden'); resolve(res); }, 200);
        }
        btnOk.onclick = () => close(true);
        btnCancel.onclick = () => close(false);
    });
}

// Exponer utilidades globales para uso en otros módulos (ej: costos.js)
window.showToast = showToast;
window.customConfirm = customConfirm;
window.leerImporte = leerImporte;
window.escribirImporte = escribirImporte;

// --- NAVEGACIÓN ---
window.showSection = function(sectionId) {
    document.querySelectorAll('main section').forEach(s => s.classList.add('hidden'));
    const target = document.getElementById('sec-' + sectionId);
    if(target) target.classList.remove('hidden');

    const titles = { 
        'dashboard': 'Dashboard', 'boletas': 'Gastos semanales', 
        'empleados': 'Gestión de personal', 'proveedores': 'Proveedores', 
        'historial': 'Historial semanal', 'ventas': 'Ventas diarias' ,
        'costos': 'Gestión de costos', 'costos': 'Gestión de costos' 
    };
    document.getElementById('section-title').innerText = titles[sectionId] || "Sección";
    if (sectionId === 'empleados' && typeof window.irASucursales === 'function') window.irASucursales();
    
    document.querySelectorAll('.nav-btn').forEach(btn => btn.classList.remove('active-link'));
    document.querySelectorAll('.nav-btn').forEach(btn => {
        if(btn.getAttribute('onclick')?.includes(`'${sectionId}'`)) btn.classList.add('active-link');
    });
};

window.logout = async function() {
    if(await customConfirm({ title: 'Cerrar sesión', text: '¿Deseas salir del sistema?', okText: 'Salir' })) {
        await signOut(window.auth);
    }
};

window.openModal = function(id) { 
    const modal = document.getElementById(id);
    if (!modal) return;
    
    modal.classList.remove('hidden'); 

    // Si abrimos el modal de empleados, reseteamos todo
    if(id === 'modal-empleado') {
        const form = document.getElementById('form-empleado');
        form.reset(); // Borra todos los inputs visibles
        document.getElementById('emp-index').value = ""; // Borra el ID oculto (CRUCIAL)
        document.getElementById('modal-emp-title').innerText = "Nuevo empleado"; // Restablece el título
        renderSucursalSelect();
        const selSuc = document.getElementById('emp-sucursal');
        if (selSuc && filtroSucursal && filtroSucursal !== 'ninguna') selSuc.value = filtroSucursal;
    }

    // Lógica existente para cargar proveedores en el select de boletas
    if(id === 'modal-boleta') {
        const form = document.getElementById('form-boleta');
        form.reset();
        delete form.dataset.editId;
        document.getElementById('modal-boleta-title').innerText = 'Registrar gasto';
        const selectProv = document.getElementById('b-proveedor');
        selectProv.innerHTML = '<option value="">Seleccionar Proveedor...</option><option value="Particular">Particular</option>';
        proveedores.forEach(p => {
            const opt = document.createElement('option'); 
            opt.value = p.nombre; 
            opt.textContent = p.nombre; 
            selectProv.appendChild(opt);
        });
    }
};

window.closeModal = function(id) { 
    document.getElementById(id).classList.add('hidden'); 
};

// --- GESTIÓN DE PERSONAL ---
document.getElementById('form-empleado').onsubmit = withSubmitGuard(
    'form-empleado',
    document.querySelector('#modal-empleado button[type="submit"]'),
    async (e) => {
    e.preventDefault();
    const id = document.getElementById('emp-index').value;
    const data = { 
        nombre: document.getElementById('emp-nombre').value, 
        puesto: document.getElementById('emp-puesto').value, 
        sueldo: leerImporte(document.getElementById('emp-sueldo').value),
        horasExtras: parseFloat(document.getElementById('emp-horas').value) || 0,
        edad: document.getElementById('emp-edad').value,
        ingreso: document.getElementById('emp-ingreso').value,
        tel: document.getElementById('emp-tel').value,
        direccion: document.getElementById('emp-direccion').value,
        vacaciones: document.getElementById('emp-vacaciones').value,
        sucursalId: document.getElementById('emp-sucursal').value || null
    };

    if (Number.isNaN(data.sueldo)) return showToast('Revisá el sueldo ingresado', 'error');

    if(id === "") {
        await addDoc(collection(window.db, "empleados"), data);
    } else {
        await updateDoc(doc(window.db, "empleados", id), data);
    }
    closeModal('modal-empleado');
    e.target.reset();
    document.getElementById('emp-index').value = "";
    showToast("Personal actualizado");
});

function montoHorasExtra(emp) {
    return (emp.horasExtras || 0) * valorHoraExtra;
}
// Días trabajados (X) todavía sin liquidar, de cualquier semana
function diasPendientes(emp) {
    return Object.values(emp.asistencia || {}).filter(r => r.x && !r.pagado).length;
}
// Horas extra cargadas en días todavía sin liquidar
function horasDeDiasPendientes(emp) {
    return Object.values(emp.asistencia || {}).filter(r => !r.pagado).reduce((s, r) => s + (r.hs || 0), 0);
}
// Horas que no pertenecen a ningún día de la grilla (cargadas antes o a mano desde Editar)
function horasAjuste(emp) {
    return Math.round(((emp.horasExtras || 0) - horasDeDiasPendientes(emp)) * 100) / 100;
}
// El sueldo cargado es el pago por día trabajado
function montoDias(emp) {
    return diasPendientes(emp) * (emp.sueldo || 0);
}
function brutoEmpleado(emp) {
    return montoDias(emp) + montoHorasExtra(emp);
}
// --- DESCUENTOS (adelantos, compras, etc.) ---
const descuentosPendientes = emp => sumar(emp.descuentos || []);
// Descuenta hasta donde alcanza el pago; lo que sobra queda para el siguiente
function repartirDescuentos(emp) {
    let disponible = brutoEmpleado(emp);
    const aplicados = [], restantes = [];
    (emp.descuentos || []).forEach(d => {
        const parte = redondear(Math.min(d.monto, Math.max(0, disponible)));
        disponible = redondear(disponible - parte);
        if (parte > 0) aplicados.push({ ...d, monto: parte });
        if (parte < d.monto) restantes.push({ ...d, monto: redondear(d.monto - parte) });
    });
    return { aplicados, restantes };
}
function totalEmpleado(emp) {
    return redondear(brutoEmpleado(emp) - sumar(repartirDescuentos(emp).aplicados));
}

// --- ASISTENCIA SEMANAL (X por día + horas extra) ---
const DIAS_CORTO = ['Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom'];
const fmtARS = (n) => '$' + (n || 0).toLocaleString('es-AR');

function fechaKey(d) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${dd}`;
}
function lunesDe(fecha) {
    const x = new Date(fecha.getFullYear(), fecha.getMonth(), fecha.getDate());
    x.setDate(x.getDate() - ((x.getDay() + 6) % 7));
    return x;
}
function fechaDesdeKey(key) {
    const [y, m, d] = key.split('-').map(Number);
    return new Date(y, m - 1, d);
}
let semanaInicio = lunesDe(fechaDesdeKey(getFechaOperativa()));

function diasDeLaSemana() {
    return Array.from({ length: 7 }, (_, i) => {
        const d = new Date(semanaInicio);
        d.setDate(d.getDate() + i);
        return d;
    });
}

window.cambiarSemana = function(delta) {
    semanaInicio = new Date(semanaInicio.getFullYear(), semanaInicio.getMonth(), semanaInicio.getDate() + delta * 7);
    updateEmpleadosTable();
};
window.irSemanaActual = function() {
    semanaInicio = lunesDe(fechaDesdeKey(getFechaOperativa()));
    updateEmpleadosTable();
};

const normalizar = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

function empleadosVisibles() {
    const input = document.getElementById('buscar-empleado');
    const q = normalizar(input ? input.value : '');
    let base = empleados;
    if (sucursales.length && filtroSucursal) {
        base = base.filter(e => (sucursalDe(e) || 'ninguna') === filtroSucursal);
    }
    if (!q) return base;
    return base.filter(e => normalizar(`${e.nombre} ${e.puesto || ''}`).includes(q));
}

// Sucursal del empleado (si la sucursal fue eliminada, queda "sin sucursal")
function sucursalDe(emp) {
    return sucursales.some(s => s.id === emp.sucursalId) ? emp.sucursalId : null;
}
function nombreSucursal(id) {
    const s = sucursales.find(x => x.id === id);
    return s ? s.nombre : '';
}

function renderSucursalSelect() {
    const sel = document.getElementById('emp-sucursal');
    if (!sel) return;
    const prev = sel.value;
    sel.innerHTML = '<option value="">Sin sucursal</option>' +
        sucursales.map(s => `<option value="${esc(s.id)}">${esc(s.nombre)}</option>`).join('');
    sel.value = sucursales.some(s => s.id === prev) ? prev : '';
}

// Pantalla inicial de Personal: elegir sucursal. Devuelve true si se muestra esa pantalla.
function renderVistaSucursal() {
    const landing = document.getElementById('personal-landing');
    const contenido = document.getElementById('personal-contenido');
    const barra = document.getElementById('barra-sucursal');
    if (!landing || !contenido || !barra) return false;

    // Sin sucursales creadas: se muestra todo el personal junto, como antes
    if (!sucursales.length) {
        filtroSucursal = null;
        landing.classList.add('hidden');
        contenido.classList.remove('hidden');
        barra.innerHTML = '';
        return false;
    }
    if (filtroSucursal && filtroSucursal !== 'ninguna' && !sucursales.some(s => s.id === filtroSucursal)) {
        filtroSucursal = null; // la sucursal ya no existe
    }

    const sinSuc = empleados.filter(e => !sucursalDe(e));

    if (!filtroSucursal) {
        const tarjeta = (id, nombre, icono, emps) => {
            const pendiente = emps.reduce((s, e) => s + totalEmpleado(e), 0);
            const conPago = emps.filter(e => totalEmpleado(e) > 0).length;
            return `
            <button onclick="setFiltroSucursal('${id}')" class="text-left bg-white rounded-xl shadow-sm border p-5 hover:border-blue-400 hover:shadow-md transition group">
                <div class="flex items-center gap-3 mb-3">
                    <div class="w-11 h-11 rounded-lg bg-blue-50 text-blue-600 flex items-center justify-center group-hover:bg-blue-600 group-hover:text-white transition"><i class="fas ${icono}"></i></div>
                    <div class="min-w-0">
                        <p class="font-black text-slate-700 text-lg leading-tight truncate">${esc(nombre)}</p>
                        <p class="text-xs text-slate-400">${emps.length} ${emps.length === 1 ? 'empleado' : 'empleados'}</p>
                    </div>
                </div>
                <div class="flex items-center justify-between text-xs">
                    <span class="font-bold text-slate-500">A pagar: <span class="text-slate-800">${fmtARS(pendiente)}</span></span>
                    ${conPago ? `<span class="bg-green-50 text-green-700 font-bold px-2 py-1 rounded-full">${conPago} con pago pendiente</span>` : '<span class="text-slate-300">Sin pagos pendientes</span>'}
                </div>
            </button>`;
        };
        landing.innerHTML = `
            <div class="mb-4">
                <h3 class="text-lg font-black text-slate-700">¿Qué sucursal querés ver?</h3>
                <p class="text-xs text-slate-400">Elegí una para ver su personal, la asistencia y su historial de pagos.</p>
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                ${sucursales.map(s => tarjeta(s.id, s.nombre, 'fa-store', empleados.filter(e => sucursalDe(e) === s.id))).join('')}
                ${sinSuc.length ? tarjeta('ninguna', 'Sin sucursal', 'fa-user-friends', sinSuc) : ''}
            </div>`;
        landing.classList.remove('hidden');
        contenido.classList.add('hidden');
        return true;
    }

    landing.classList.add('hidden');
    contenido.classList.remove('hidden');
    const esReal = filtroSucursal !== 'ninguna';
    const nombre = esReal ? nombreSucursal(filtroSucursal) : 'Sin sucursal';
    const cant = empleados.filter(e => (sucursalDe(e) || 'ninguna') === filtroSucursal).length;
    barra.innerHTML = `
        <div class="bg-white rounded-lg shadow-sm border p-3 flex flex-wrap items-center justify-between gap-2">
            <div class="flex flex-wrap items-center gap-3">
                <button onclick="irASucursales()" class="px-3 py-2 rounded-lg bg-slate-100 text-slate-600 text-xs font-bold hover:bg-slate-200 transition">
                    <i class="fas fa-arrow-left mr-1"></i> Sucursales
                </button>
                <h4 class="font-black text-slate-700 text-lg"><i class="fas ${esReal ? 'fa-store' : 'fa-user-friends'} text-blue-500 mr-2"></i>${esc(nombre)}</h4>
                <span class="text-xs text-slate-400">${cant} ${cant === 1 ? 'empleado' : 'empleados'}</span>
            </div>
            ${esReal ? `<div class="flex items-center gap-1">
                <button onclick="editarSucursal('${filtroSucursal}')" class="text-[11px] font-bold text-slate-500 hover:text-blue-600 px-2 py-1" title="Cambiar el nombre"><i class="fas fa-pen mr-1"></i>Renombrar</button>
                <button onclick="eliminarSucursal('${filtroSucursal}')" class="text-[11px] font-bold text-slate-400 hover:text-red-500 px-2 py-1" title="Eliminar sucursal"><i class="fas fa-trash mr-1"></i>Eliminar</button>
            </div>` : ''}
        </div>`;
    return false;
}

window.setFiltroSucursal = function(id) {
    filtroSucursal = id;
    seleccionados.clear(); // la selección de pago masivo no se arrastra entre sucursales
    const buscador = document.getElementById('buscar-empleado');
    if (buscador) buscador.value = '';
    setVistaPersonal('semana');
    updateEmpleadosTable();
    window.scrollTo({ top: 0 });
};

// Volver a la pantalla de elección de sucursal (también al tocar "Personal" en el menú)
window.irASucursales = function() {
    filtroSucursal = null;
    seleccionados.clear();
    const buscador = document.getElementById('buscar-empleado');
    if (buscador) buscador.value = '';
    if (document.getElementById('vista-semana')) setVistaPersonal('semana');
    updateEmpleadosTable();
};

window.abrirNuevaSucursal = function() {
    document.getElementById('modal-suc-title').innerText = 'Nueva sucursal';
    document.getElementById('suc-id').value = '';
    document.getElementById('suc-nombre').value = '';
    document.getElementById('modal-sucursal').classList.remove('hidden');
    setTimeout(() => document.getElementById('suc-nombre').focus(), 50);
};

window.editarSucursal = function(id) {
    const s = sucursales.find(x => x.id === id);
    if (!s) return;
    document.getElementById('modal-suc-title').innerText = 'Renombrar sucursal';
    document.getElementById('suc-id').value = id;
    document.getElementById('suc-nombre').value = s.nombre;
    document.getElementById('modal-sucursal').classList.remove('hidden');
    setTimeout(() => document.getElementById('suc-nombre').focus(), 50);
};

document.getElementById('form-sucursal').onsubmit = withSubmitGuard(
    'form-sucursal',
    document.querySelector('#modal-sucursal button[type="submit"]'),
    async () => {
        const id = document.getElementById('suc-id').value;
        const nombre = document.getElementById('suc-nombre').value.trim();
        if (!nombre) return;
        if (sucursales.some(s => s.id !== id && normalizar(s.nombre) === normalizar(nombre))) {
            showToast('Ya existe una sucursal con ese nombre');
            return;
        }
        if (id) {
            await updateDoc(doc(window.db, "sucursales", id), { nombre });
            showToast('Sucursal renombrada');
        } else {
            const ref = await addDoc(collection(window.db, "sucursales"), { nombre, creadoEn: new Date().toISOString() });
            filtroSucursal = null; // vuelve a la pantalla de sucursales, donde aparece la nueva
            showToast(`Sucursal "${nombre}" creada`);
        }
        closeModal('modal-sucursal');
        updateEmpleadosTable();
    }
);

window.eliminarSucursal = async function(id) {
    const s = sucursales.find(x => x.id === id);
    if (!s) return;
    const emps = empleados.filter(e => sucursalDe(e) === id);
    if (!(await customConfirm({
        title: 'Eliminar sucursal',
        text: `¿Eliminar la sucursal "${s.nombre}"?${emps.length ? ` Sus ${emps.length} ${emps.length === 1 ? 'empleado pasa' : 'empleados pasan'} a "Sin sucursal".` : ''} Los pagos ya registrados conservan el nombre de la sucursal.`,
        type: 'red'
    }))) return;
    try {
        const batch = writeBatch(window.db);
        emps.forEach(e => batch.update(doc(window.db, "empleados", e.id), { sucursalId: null }));
        batch.delete(doc(window.db, "sucursales", id));
        await batch.commit();
        filtroSucursal = null;
        showToast('Sucursal eliminada');
    } catch (err) {
        console.error(err);
        showToast('Error al eliminar la sucursal', 'error');
    }
};

window.moverEmpleado = async function(id, sucursalId) {
    try {
        await updateDoc(doc(window.db, "empleados", id), { sucursalId: sucursalId || null });
        const emp = empleados.find(e => e.id === id);
        showToast(`${emp ? emp.nombre : 'Empleado'} → ${sucursalId ? nombreSucursal(sucursalId) : 'Sin sucursal'}`);
    } catch (err) {
        console.error(err);
        showToast('Error al mover al empleado', 'error');
    }
};



window.limpiarBusquedaEmpleado = function() {
    const input = document.getElementById('buscar-empleado');
    if (input) { input.value = ''; input.focus(); }
    updateEmpleadosTable();
};

window.updateEmpleadosTable = updateEmpleadosTable;
function updateEmpleadosTable() {
    const lista = document.getElementById('lista-empleados');
    if (!lista) return;

    // Solo quedan seleccionados los que existen y tienen algo para pagar
    [...seleccionados].forEach(id => {
        const e = empleados.find(x => x.id === id);
        if (!e || totalEmpleado(e) <= 0) seleccionados.delete(id);
    });
    if (renderVistaSucursal()) return; // se muestra la pantalla de sucursales
    renderBarraPagoMasivo();

    const dias = diasDeLaSemana();
    const hoyKey = getFechaOperativa();
    const corto = { day: 'numeric', month: 'short' };
    const label = document.getElementById('label-semana');
    if (label) {
        label.innerText = `${dias[0].toLocaleDateString('es-AR', corto)} – ${dias[6].toLocaleDateString('es-AR', corto)} ${dias[6].getFullYear()}`;
    }

    const visibles = empleadosVisibles();
    const btnLimpiar = document.getElementById('btn-limpiar-busqueda');
    if (btnLimpiar) btnLimpiar.classList.toggle('hidden', !document.getElementById('buscar-empleado').value);

    const renderCard = (emp) => {
        const asist = emp.asistencia || {};
        let diasTrab = 0, hsSemana = 0;

        const celdas = dias.map((d, i) => {
            const key = fechaKey(d);
            const r = asist[key] || {};
            const trabajo = !!r.x;
            const pagado = !!r.pagado;
            if (trabajo) diasTrab++;
            hsSemana += r.hs || 0;
            const esHoy = key === hoyKey;

            const btnCls = pagado
                ? 'bg-slate-200 border-slate-300 text-slate-500 cursor-not-allowed'
                : trabajo
                    ? 'bg-blue-600 border-blue-600 text-white shadow-sm'
                    : 'bg-white border-slate-200 text-transparent hover:border-blue-300 hover:bg-blue-50';

            return `
                <div class="flex flex-col items-center gap-1.5 min-w-0">
                    <div class="text-center leading-tight ${esHoy ? 'text-blue-600' : 'text-slate-400'}">
                        <p class="text-[10px] font-black uppercase">${DIAS_CORTO[i]}</p>
                        <p class="text-[11px] ${esHoy ? 'font-black' : 'font-medium'}">${d.getDate()}</p>
                    </div>
                    <button onclick="toggleDia('${emp.id}','${key}')"
                            title="${pagado ? 'Día ya liquidado' : trabajo ? 'Trabajó (tocá para quitar)' : 'Marcar como trabajado'}"
                            class="w-full h-10 rounded-lg border-2 font-black text-base transition ${btnCls}">
                        ${pagado && (trabajo || r.hs > 0) ? '<i class="fas fa-lock text-[10px]"></i>' : 'X'}
                    </button>
                    <input type="number" step="0.5" min="0" max="24" placeholder="hs"
                           value="${r.hs > 0 ? r.hs : ''}"
                           ${pagado ? 'disabled' : ''}
                           onchange="setHorasDia('${emp.id}','${key}', this.value)"
                           onkeypress="if(event.key==='Enter') this.blur()"
                           class="w-full p-1 text-center text-xs border rounded-lg outline-none focus:border-green-500 transition
                                  ${r.hs > 0 ? 'bg-green-50 text-green-700 font-bold border-green-200' : ''}
                                  disabled:bg-slate-50 disabled:text-slate-400 disabled:cursor-not-allowed">
                </div>`;
        }).join('');

        const hsPend = emp.horasExtras || 0;
        const diasPend = diasPendientes(emp);
        const ajuste = horasAjuste(emp);
        const pagable = brutoEmpleado(emp) > 0;
        const sueldo = emp.sueldo || 0;

        return `
        <div class="bg-white rounded-lg shadow-sm border p-4 space-y-4">
            <div class="flex flex-col md:flex-row md:items-start md:justify-between gap-3">
                <div class="min-w-0">
                    <label class="flex items-center gap-2 ${pagable ? 'cursor-pointer' : 'cursor-not-allowed opacity-60'}" title="${pagable ? 'Seleccionar para pago masivo' : 'No tiene nada para pagar'}">
                        <input type="checkbox" class="w-4 h-4 accent-blue-600" ${seleccionados.has(emp.id) ? 'checked' : ''} ${pagable ? '' : 'disabled'}
                               onchange="toggleSeleccion('${emp.id}')">
                        <span class="font-bold text-slate-700 text-lg leading-tight">${emp.nombre}</span>
                    </label>
                    <p class="text-xs text-slate-500 font-medium">${emp.puesto || ''}
                        <span class="text-[10px] text-slate-400">${emp.tel ? '• ' + emp.tel : ''} ${emp.edad ? `• ${emp.edad} años` : ''}</span>
                    </p>
                    ${sucursales.length ? `<select onchange="moverEmpleado('${emp.id}', this.value)" title="Cambiar de sucursal"
                            class="mt-1 text-[11px] font-bold text-slate-600 bg-slate-50 border rounded-md px-1.5 py-0.5 outline-none focus:border-blue-500 max-w-full">
                            <option value="">Sin sucursal</option>
                            ${sucursales.map(s => `<option value="${esc(s.id)}" ${sucursalDe(emp) === s.id ? 'selected' : ''}>${esc(s.nombre)}</option>`).join('')}
                        </select>` : ''}
                    ${emp.vacaciones ? `<p class="text-[10px] text-orange-600 font-bold mt-1"><i class="fas fa-umbrella-beach mr-1"></i> ${emp.vacaciones}</p>` : ''}
                </div>
                <div class="flex items-center gap-3 md:text-right">
                    <div class="flex flex-col md:items-end">
                        <span class="text-[10px] uppercase font-bold text-slate-400">Sueldo por día: <span class="text-blue-600">${fmtARS(sueldo)}</span></span>
                        <span class="text-[11px] text-slate-600 font-bold">${diasPend} ${diasPend === 1 ? 'día' : 'días'} × ${fmtARS(sueldo)} = ${fmtARS(montoDias(emp))}</span>
                        ${hsPend > 0 ? `<span class="text-[11px] text-green-600 font-black">+ ${hsPend} hs extra × ${fmtARS(valorHoraExtra)} = ${fmtARS(montoHorasExtra(emp))}</span>` : ''}
                        ${descuentosPendientes(emp) > 0 ? `<span class="text-[11px] text-red-600 font-black">- ${fmtARS(sumar(repartirDescuentos(emp).aplicados))} descuentos</span>` : ''}
                        <span class="text-sm text-slate-800 font-black border-t mt-0.5 pt-0.5">Le corresponde: ${fmtARS(totalEmpleado(emp))}</span>
                    </div>
                    <div class="flex items-center gap-1">
                        <button onclick="cargarSueldoComoGasto('${emp.id}')" class="text-[10px] bg-blue-100 text-blue-700 px-2 py-1.5 rounded-lg font-bold hover:bg-blue-200 transition">PAGAR</button>
                        <button onclick="editEmpleado('${emp.id}')" class="text-slate-400 hover:text-blue-600 p-1"><i class="fas fa-edit"></i></button>
                        <button onclick="deleteEmpleado('${emp.id}')" class="text-slate-300 hover:text-red-500 p-1"><i class="fas fa-trash"></i></button>
                    </div>
                </div>
            </div>

            <div class="grid grid-cols-7 gap-1.5 sm:gap-2">${celdas}</div>

            <div class="flex flex-wrap items-center gap-2 text-[11px] font-bold">
                ${ajuste !== 0 ? `<span class="bg-amber-50 text-amber-700 border border-amber-200 pl-2 pr-1 py-1 rounded-full flex items-center gap-1">
                    <i class="fas fa-pen mr-0.5"></i>${ajuste > 0 ? '+' : ''}${ajuste} hs extra sin día asignado
                    <button onclick="quitarAjusteHoras('${emp.id}')" class="ml-1 bg-amber-500 text-white px-2 rounded-full hover:bg-amber-600 transition">Quitar</button>
                </span>` : ''}
                <span class="bg-blue-50 text-blue-700 px-2 py-1 rounded-full"><i class="fas fa-calendar-check mr-1"></i>${diasTrab} ${diasTrab === 1 ? 'día trabajado' : 'días trabajados'} esta semana</span>
                <span class="bg-green-50 text-green-700 px-2 py-1 rounded-full"><i class="fas fa-clock mr-1"></i>${hsSemana} hs extra esta semana (${fmtARS(hsSemana * valorHoraExtra)})</span>
            </div>
            ${seccionDescuentos(emp)}
        </div>`;
    };

    let html;
    if (!visibles.length) {
        html = `<div class="bg-white rounded-lg border p-8 text-center text-slate-400 italic text-sm">${!empleados.length ? 'Sin personal registrado.' : document.getElementById('buscar-empleado').value ? 'Ningún empleado coincide con la búsqueda.' : 'No hay empleados en esta sucursal.'}</div>`;
    } else {
        html = visibles.map(renderCard).join('');
    }
    lista.innerHTML = html;
}

async function guardarDia(id, fecha, x, hs) {
    const emp = empleados.find(e => e.id === id);
    if (!emp) return;
    const prev = (emp.asistencia || {})[fecha] || {};
    if (prev.pagado) { showToast('Ese día ya fue liquidado'); return; }
    const delta = hs - (prev.hs || 0);
    const upd = { [`asistencia.${fecha}`]: { x, hs } };
    if (delta !== 0) upd.horasExtras = increment(delta);
    try {
        await updateDoc(doc(window.db, "empleados", id), upd);
    } catch (err) {
        console.error(err);
        showToast('Error al guardar. Intentá de nuevo.', 'error');
    }
}

window.toggleDia = async function(id, fecha) {
    const emp = empleados.find(e => e.id === id);
    const r = ((emp && emp.asistencia) || {})[fecha] || {};
    if (r.pagado) { showToast('Ese día ya fue liquidado'); return; }
    if (r.x) {
        // Quitar la X no borra las horas extra: son independientes
        await guardarDia(id, fecha, false, r.hs || 0);
    } else {
        // Al marcar una X el empleado queda seleccionado para el pago masivo
        seleccionados.add(id);
        await guardarDia(id, fecha, true, r.hs || 0);
    }
};

window.quitarAjusteHoras = async function(id) {
    const emp = empleados.find(e => e.id === id);
    if (!emp) return;
    const aj = horasAjuste(emp);
    if (aj === 0) return;
    if (!(await customConfirm({
        title: 'Quitar ajuste',
        text: `Se van a quitar ${aj} hs extra sin día asignado de ${emp.nombre}. ¿Continuar?`,
        type: 'red'
    }))) return;
    try {
        await updateDoc(doc(window.db, "empleados", id), { horasExtras: increment(-aj) });
        showToast("Ajuste de horas quitado");
    } catch (err) {
        console.error(err);
        showToast('Error al guardar. Intentá de nuevo.', 'error');
    }
};

window.setHorasDia = async function(id, fecha, valor) {
    const emp = empleados.find(e => e.id === id);
    const r = ((emp && emp.asistencia) || {})[fecha] || {};
    if (r.pagado) { showToast('Ese día ya fue liquidado'); return; }
    const hs = Math.min(24, Math.max(0, parseFloat(valor) || 0));
    if (hs > 0 && !valorHoraExtra) {
        showToast("Cargá el valor de la hora extra (botón verde arriba) para ver el monto");
    }
    if (hs > 0) seleccionados.add(id);
    await guardarDia(id, fecha, !!r.x, hs);
};

// Arma el registro de historial y los cambios al empleado para un pago
function armarPago(emp, loteId) {
    const sueldo = emp.sueldo || 0;
    const valor = valorHoraExtra || 0;
    const hs = emp.horasExtras || 0;
    const dias = diasPendientes(emp);

    // Detalle día por día de lo que se está liquidando
    const detalleDias = Object.entries(emp.asistencia || {})
        .filter(([f, r]) => !r.pagado && (r.x || r.hs > 0))
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([f, r]) => ({
            fecha: f,
            trabajo: !!r.x,
            hs: r.hs || 0,
            montoDia: r.x ? sueldo : 0,
            montoHoras: (r.hs || 0) * valor
        }));
    const fechas = detalleDias.map(d => d.fecha);
    const ajusteHs = horasAjuste(emp);

    const { aplicados, restantes } = repartirDescuentos(emp);

    const pago = {
        empleadoId: emp.id,
        empleadoNombre: emp.nombre,
        puesto: emp.puesto || '',
        tel: emp.tel || '',
        sucursalId: sucursalDe(emp),
        sucursalNombre: nombreSucursal(sucursalDe(emp)),
        sueldoPorDia: sueldo,
        valorHoraExtra: valor,
        diasTrabajados: dias,
        horasExtra: hs,
        horasEnDias: Math.round((hs - ajusteHs) * 100) / 100,
        horasAjuste: ajusteHs,
        montoDias: montoDias(emp),
        montoHorasExtra: montoHorasExtra(emp),
        montoBruto: brutoEmpleado(emp),
        descuentos: aplicados,
        montoDescuentos: sumar(aplicados),
        total: totalEmpleado(emp),
        detalleDias,
        desde: fechas[0] || null,
        hasta: fechas[fechas.length - 1] || null,
        fechaPago: getFechaOperativa(),
        creadoEn: new Date().toISOString(),
        pagoMasivo: !!loteId,
        loteId: loteId || null
    };

    // Dejar liquidados los días y reiniciar las horas
    const upd = { horasExtras: 0, descuentos: restantes };
    Object.entries(emp.asistencia || {}).forEach(([f, r]) => {
        if (!r.pagado && (r.x || r.hs > 0)) upd[`asistencia.${f}`] = { ...r, pagado: true };
    });
    return { pago, upd };
}

window.cargarSueldoComoGasto = async function(id) {
    const emp = empleados.find(e => e.id === id);
    if (!emp) return;
    const dias = diasPendientes(emp);
    const hs = emp.horasExtras || 0;
    const totalSueldo = totalEmpleado(emp);

    if (brutoEmpleado(emp) <= 0) {
        showToast(`${emp.nombre} no tiene días trabajados ni horas extra para pagar`);
        return;
    }

    const partes = [`${dias} ${dias === 1 ? 'día' : 'días'} trabajados (${fmtARS(montoDias(emp))})`];
    if (hs > 0) partes.push(`${hs} hs extra (${fmtARS(montoHorasExtra(emp))})`);

    const { aplicados, restantes } = repartirDescuentos(emp);
    let textoDesc = aplicados.length ? ` Se descuentan ${fmtARS(sumar(aplicados))}.` : '';
    if (restantes.length) textoDesc += ` Quedan ${fmtARS(sumar(restantes))} para descontar en el próximo pago.`;

    if (!(await customConfirm({
        title: 'Registrar pago',
        text: `¿Registrar pago de ${fmtARS(totalSueldo)} para ${emp.nombre}? Incluye ${partes.join(' + ')}.${textoDesc} Se guarda en el historial de pagos de Personal y los días y horas quedan liquidados.`
    }))) return;

    const { pago, upd } = armarPago(emp, null);
    try {
        const batch = writeBatch(window.db);
        batch.set(doc(collection(window.db, "pagos_personal")), pago);
        batch.update(doc(window.db, "empleados", id), upd);
        await batch.commit();
        showToast("Pago registrado en el historial de Personal");
    } catch (err) {
        console.error(err);
        showToast('Error al registrar el pago. Intentá de nuevo.', 'error');
    }
};

const borradoresDesc = {}; // lo que se está escribiendo, para no perderlo si la lista se redibuja
const guardandoDesc = new Set();
// Los descuentos cargados antes tenían además un "tipo"
const conceptoDesc = d => [d.tipo, d.detalle].filter(Boolean).join(': ');

function seccionDescuentos(emp) {
    const lista = emp.descuentos || [];
    const b = borradoresDesc[emp.id] || {};
    const campo = 'p-2 text-sm border border-slate-200 rounded-lg outline-none focus:border-red-400 bg-white';
    const guardar = c => `oninput="guardarBorradorDesc('${emp.id}', '${c}', this.value)"`;
    return `
    <div class="border-t pt-3 space-y-2">
        <p class="flex justify-between text-sm font-bold text-slate-600">Descuentos
            ${lista.length ? `<span class="text-red-600">${fmtARS(sumar(lista))} pendiente</span>` : ''}</p>
        ${lista.map(d => `
            <div class="flex items-center gap-2 bg-red-50 rounded-lg pl-3 pr-1 py-1 text-sm">
                <span class="flex-1 min-w-0 text-slate-700 break-words">${esc(conceptoDesc(d))} <span class="text-xs text-slate-400">${fmtFecha(d.fecha)}</span></span>
                <b class="text-red-600 whitespace-nowrap">${fmtARS(d.monto)}</b>
                <button type="button" onclick="quitarDescuento('${emp.id}', '${esc(d.id)}')" class="text-slate-400 hover:text-red-600 px-2 py-1" title="Quitar descuento" aria-label="Quitar descuento"><i class="fas fa-times"></i></button>
            </div>`).join('')}
        <form onsubmit="agregarDescuento(event, '${emp.id}')" class="flex flex-wrap gap-2">
            <input id="desc-detalle-${emp.id}" type="text" required placeholder="¿Qué se descuenta?" aria-label="Qué se descuenta" value="${esc(b.detalle)}" ${guardar('detalle')} class="${campo} flex-1 min-w-[180px]">
            <input type="text" inputmode="decimal" required placeholder="Monto $" aria-label="Monto a descontar" value="${esc(b.monto)}" ${guardar('monto')} class="${campo} w-32">
            <input type="date" required aria-label="Fecha del descuento" value="${esc(b.fecha || fechaDeHoy())}" ${guardar('fecha')} class="${campo}">
            <button type="submit" class="bg-red-600 text-white px-4 py-2 rounded-lg text-sm font-bold hover:bg-red-700 transition">Descontar</button>
        </form>
    </div>`;
}

window.guardarBorradorDesc = function(id, campo, valor) {
    (borradoresDesc[id] ||= {})[campo] = valor;
};

window.agregarDescuento = async function(e, id) {
    e.preventDefault();
    const emp = empleados.find(x => x.id === id);
    if (!emp || guardandoDesc.has(id)) return;
    const b = borradoresDesc[id] || {};
    const detalle = (b.detalle || '').trim();
    const monto = leerImporte(b.monto || '');
    if (!detalle) return showToast('Escribí qué se descuenta', 'error');
    if (!(monto > 0)) return showToast('Revisá el monto ingresado', 'error');

    const lista = [...(emp.descuentos || []), { id: `d${Date.now()}`, detalle, monto, fecha: b.fecha || fechaDeHoy() }];
    guardandoDesc.add(id);
    delete borradoresDesc[id];
    try {
        await updateDoc(doc(window.db, "empleados", id), { descuentos: lista });
        showToast('Descuento agregado');
    } catch (err) {
        console.error(err);
        borradoresDesc[id] = b;
        updateEmpleadosTable();
        showToast('Error al guardar el descuento', 'error');
    } finally {
        guardandoDesc.delete(id);
    }
};

window.quitarDescuento = async function(empId, descId) {
    const emp = empleados.find(e => e.id === empId);
    const d = emp?.descuentos?.find(x => x.id === descId);
    if (!d) return;
    if (!(await customConfirm({ title: 'Quitar descuento', text: `¿Quitar "${conceptoDesc(d)}" por ${fmtARS(d.monto)}?`, okText: 'Quitar', type: 'red' }))) return;
    try {
        await updateDoc(doc(window.db, "empleados", empId), { descuentos: emp.descuentos.filter(x => x.id !== descId) });
        showToast('Descuento quitado');
    } catch (err) {
        console.error(err);
        showToast('Error al quitar el descuento', 'error');
    }
};

// --- PAGO MASIVO ---
const seleccionados = new Set();

function empleadosPagables() {
    return empleadosVisibles().filter(e => brutoEmpleado(e) > 0);
}

function renderBarraPagoMasivo() {
    const bar = document.getElementById('barra-pago-masivo');
    if (!bar) return;
    const sel = empleados.filter(e => seleccionados.has(e.id));
    const total = sel.reduce((s, e) => s + totalEmpleado(e), 0);
    const pagables = empleadosPagables().length;
    const visiblesIds = new Set(empleadosVisibles().map(e => e.id));
    const selVisibles = sel.filter(e => visiblesIds.has(e.id)).length;
    const ocultos = sel.length - selVisibles;
    const todos = pagables > 0 && selVisibles === pagables;
    bar.innerHTML = `
        <div class="bg-white rounded-lg shadow-lg border p-3 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
            <label class="flex items-center gap-2 text-sm font-bold text-slate-600 ${pagables ? 'cursor-pointer' : 'opacity-50 cursor-not-allowed'}">
                <input type="checkbox" class="w-4 h-4 accent-blue-600" ${todos ? 'checked' : ''} ${pagables ? '' : 'disabled'} onchange="toggleSeleccionTodos()">
                Seleccionar todos
                <span class="text-[11px] font-medium text-slate-400">(${selVisibles} de ${pagables} con pago pendiente${ocultos ? ` · ${ocultos} más seleccionado${ocultos === 1 ? '' : 's'} fuera de la búsqueda` : ''})</span>
            </label>
            <div class="flex items-center gap-3 sm:justify-end">
                <div class="text-right leading-tight">
                    <p class="text-[10px] uppercase font-bold text-slate-400">Total a pagar</p>
                    <p class="text-lg font-black ${sel.length ? 'text-slate-800' : 'text-slate-300'}">${fmtARS(total)}</p>
                </div>
                <button onclick="pagarSeleccionados()" ${sel.length ? '' : 'disabled'}
                        class="px-4 py-2.5 rounded-lg font-bold text-sm text-white transition shadow-sm ${sel.length ? 'bg-blue-600 hover:bg-blue-700' : 'bg-slate-300 cursor-not-allowed'}">
                    <i class="fas fa-money-check-alt mr-1"></i> Pagar seleccionados${sel.length ? ` (${sel.length})` : ''}
                </button>
            </div>
        </div>`;
}

window.toggleSeleccion = function(id) {
    seleccionados.has(id) ? seleccionados.delete(id) : seleccionados.add(id);
    updateEmpleadosTable();
};

window.toggleSeleccionTodos = function() {
    const pagables = empleadosPagables();
    const todos = pagables.length > 0 && pagables.every(e => seleccionados.has(e.id));
    pagables.forEach(e => todos ? seleccionados.delete(e.id) : seleccionados.add(e.id));
    updateEmpleadosTable();
};

window.pagarSeleccionados = async function() {
    const sel = empleados.filter(e => seleccionados.has(e.id) && brutoEmpleado(e) > 0);
    if (!sel.length) { showToast('Seleccioná al menos un empleado con pago pendiente'); return; }

    const total = sel.reduce((s, e) => s + totalEmpleado(e), 0);
    const detalle = sel.map(e => `• ${e.nombre}: ${fmtARS(totalEmpleado(e))} (${diasPendientes(e)} ${diasPendientes(e) === 1 ? 'día' : 'días'}${(e.horasExtras || 0) > 0 ? ` + ${e.horasExtras} hs extra` : ''}${descuentosPendientes(e) > 0 ? `, descuento ${fmtARS(sumar(repartirDescuentos(e).aplicados))}` : ''})`).join('\n');

    if (!(await customConfirm({
        title: 'Pago masivo',
        text: `Se van a pagar ${sel.length} ${sel.length === 1 ? 'empleado' : 'empleados'} por un total de ${fmtARS(total)}:\n\n${detalle}\n\nEn el historial de Personal queda un registro por cada uno.`,
        okText: `Pagar ${fmtARS(total)}`
    }))) return;

    const loteId = `lote-${Date.now()}`;
    try {
        const batch = writeBatch(window.db);
        sel.forEach(emp => {
            const { pago, upd } = armarPago(emp, loteId);
            batch.set(doc(collection(window.db, "pagos_personal")), pago);
            batch.update(doc(window.db, "empleados", emp.id), upd);
        });
        await batch.commit();
        sel.forEach(e => seleccionados.delete(e.id));
        showToast(`Pago masivo registrado: ${sel.length} ${sel.length === 1 ? 'pago' : 'pagos'} por ${fmtARS(total)}`);
    } catch (err) {
        console.error(err);
        showToast('Error en el pago masivo. No se registró ningún pago, intentá de nuevo.', 'error');
    }
};

// --- HISTORIAL DE PAGOS DE PERSONAL ---
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtFecha = (key) => {
    if (!key) return '—';
    const [y, m, d] = key.split('-');
    return `${d}/${m}/${y}`;
};
const nombreDia = (key) => {
    const n = fechaDesdeKey(key).toLocaleDateString('es-AR', { weekday: 'long' });
    return n.charAt(0).toUpperCase() + n.slice(1);
};
const hpAbiertos = new Set();
let pagosFiltrados = [];

window.setVistaPersonal = function(v) {
    document.getElementById('vista-semana').classList.toggle('hidden', v !== 'semana');
    document.getElementById('vista-historial').classList.toggle('hidden', v !== 'historial');
    const on = ['bg-blue-600', 'text-white'], off = ['bg-white', 'text-slate-600', 'border'];
    const tS = document.getElementById('tab-semana'), tH = document.getElementById('tab-historial');
    [[tS, v === 'semana'], [tH, v === 'historial']].forEach(([el, activo]) => {
        on.forEach(c => el.classList.toggle(c, activo));
        off.forEach(c => el.classList.toggle(c, !activo));
    });
    if (v === 'historial') renderHistorialPersonal();
};

window.limpiarFiltrosHistorialPersonal = function() {
    document.getElementById('hp-empleado').value = '';
    document.getElementById('hp-mes').value = '';
    document.getElementById('hp-semana').value = '';
    renderHistorialPersonal();
};

window.toggleDetallePago = function(id) {
    hpAbiertos.has(id) ? hpAbiertos.delete(id) : hpAbiertos.add(id);
    renderHistorialPersonal();
};

window.borrarPagoPersonal = async function(id) {
    const p = pagosPersonal.find(x => x.id === id);
    if (!p) return;
    if (await customConfirm({
        title: 'Borrar registro de pago',
        text: `¿Borrar el pago de ${fmtARS(p.total)} a ${p.empleadoNombre} del ${fmtFecha(p.fechaPago)}? Solo se borra del historial: los días siguen liquidados.`,
        type: 'red'
    })) {
        await deleteDoc(doc(window.db, "pagos_personal", id));
        showToast("Registro eliminado");
    }
};

// Lunes (YYYY-MM-DD) de la semana a la que pertenece una fecha YYYY-MM-DD
function lunesDeSemana(key) {
    const [y, m, d] = String(key || '').split('-').map(Number);
    if (!y || !m || !d) return '';
    const f = new Date(y, m - 1, d);
    f.setDate(f.getDate() - ((f.getDay() + 6) % 7));
    return `${f.getFullYear()}-${String(f.getMonth() + 1).padStart(2, '0')}-${String(f.getDate()).padStart(2, '0')}`;
}
// Semana de un pago: la del último día trabajado que cubre (si no tiene período, la de la fecha de pago)
const semanaDePago = (p) => lunesDeSemana(p.hasta || p.fechaPago);
function domingoDeSemana(lunesKey) {
    const [y, m, d] = lunesKey.split('-').map(Number);
    const f = new Date(y, m - 1, d + 6);
    return `${f.getFullYear()}-${String(f.getMonth() + 1).padStart(2, '0')}-${String(f.getDate()).padStart(2, '0')}`;
}

function renderHistorialPersonal() {
    const lista = document.getElementById('hp-lista');
    const sel = document.getElementById('hp-empleado');
    if (!lista || !sel) return;

    // Todo el historial se filtra por la sucursal elegida (si hay sucursales)
    const sucDePago = (p) => sucursales.some(s => s.id === p.sucursalId) ? p.sucursalId : null;
    const enSucursal = (suc) => !(sucursales.length && filtroSucursal) || (suc || 'ninguna') === filtroSucursal;
    const pagosRama = pagosPersonal.filter(p => enSucursal(sucDePago(p)));

    // Selector de empleados (incluye empleados ya eliminados que tienen pagos)
    const prevSel = sel.value;
    const mapa = new Map();
    empleados.filter(e => enSucursal(sucursalDe(e))).forEach(e => mapa.set(e.id, e.nombre));
    pagosRama.forEach(p => { if (!mapa.has(p.empleadoId)) mapa.set(p.empleadoId, `${p.empleadoNombre}${empleados.some(e => e.id === p.empleadoId) ? '' : ' (eliminado)'}`); });
    sel.innerHTML = '<option value="">Todos los empleados</option>' +
        [...mapa].map(([id, n]) => `<option value="${esc(id)}">${esc(n)}</option>`).join('');
    sel.value = mapa.has(prevSel) ? prevSel : '';

    const mes = document.getElementById('hp-mes').value;

    // Selector de semanas (lunes a domingo, según el período trabajado del pago), de la más nueva a la más vieja
    const selSem = document.getElementById('hp-semana');
    const prevSem = selSem.value;
    const conteoSem = new Map();
    pagosRama
        .filter(p => (!sel.value || p.empleadoId === sel.value) && (!mes || (p.fechaPago || '').startsWith(mes)))
        .forEach(p => { const l = semanaDePago(p); if (l) conteoSem.set(l, (conteoSem.get(l) || 0) + 1); });
    const semanas = [...conteoSem.keys()].sort().reverse();
    selSem.innerHTML = '<option value="">Todas las semanas</option>' +
        semanas.map((l, i) => `<option value="${l}">${i === 0 ? 'Última: ' : ''}${fmtFecha(l)} al ${fmtFecha(domingoDeSemana(l))} (${conteoSem.get(l)})</option>`).join('');
    selSem.value = conteoSem.has(prevSem) ? prevSem : '';

    pagosFiltrados = pagosRama.filter(p =>
        (!sel.value || p.empleadoId === sel.value) &&
        (!mes || (p.fechaPago || '').startsWith(mes)) &&
        (!selSem.value || semanaDePago(p) === selSem.value)
    );

    const sum = (k) => pagosFiltrados.reduce((s, p) => s + (p[k] || 0), 0);
    const kpi = (titulo, valor, cls) => `
        <div class="bg-white rounded-lg shadow-sm border p-3">
            <p class="text-[10px] uppercase font-bold text-slate-400">${titulo}</p>
            <p class="text-lg font-black ${cls}">${valor}</p>
        </div>`;
    document.getElementById('hp-resumen').innerHTML =
        kpi('Total pagado', fmtARS(sum('total')), 'text-slate-800') +
        kpi('Pagos registrados', pagosFiltrados.length, 'text-blue-600') +
        kpi('Días trabajados', sum('diasTrabajados'), 'text-blue-600') +
        kpi('Horas extra', sum('horasExtra') + ' hs', 'text-green-600');

    lista.innerHTML = pagosFiltrados.map(p => {
        const abierto = hpAbiertos.has(p.id);
        const hora = p.creadoEn ? new Date(p.creadoEn).toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit' }) : '';
        const periodo = p.desde ? (p.desde === p.hasta ? fmtFecha(p.desde) : `${fmtFecha(p.desde)} al ${fmtFecha(p.hasta)}`) : '—';

        const filasDias = (p.detalleDias || []).map(d => `
            <tr class="border-t">
                <td class="py-1.5 pr-3 font-medium text-slate-700">${nombreDia(d.fecha)} ${fmtFecha(d.fecha)}</td>
                <td class="py-1.5 pr-3 text-center">${d.trabajo ? '<span class="font-black text-blue-600">X</span>' : '—'}</td>
                <td class="py-1.5 pr-3 text-center">${d.hs > 0 ? d.hs : '—'}</td>
                <td class="py-1.5 pr-3 text-right">${fmtARS(d.montoDia)}</td>
                <td class="py-1.5 text-right">${fmtARS(d.montoHoras)}</td>
            </tr>`).join('');
        const filaAjuste = p.horasAjuste ? `
            <tr class="border-t bg-amber-50">
                <td class="py-1.5 pr-3 font-medium text-amber-700">Sin día asignado (ajuste)</td>
                <td class="py-1.5 pr-3 text-center">—</td>
                <td class="py-1.5 pr-3 text-center">${p.horasAjuste}</td>
                <td class="py-1.5 pr-3 text-right">${fmtARS(0)}</td>
                <td class="py-1.5 text-right">${fmtARS(p.horasAjuste * (p.valorHoraExtra || 0))}</td>
            </tr>` : '';

        return `
        <div class="bg-white rounded-lg shadow-sm border overflow-hidden">
            <div class="p-4 flex flex-col md:flex-row md:items-center md:justify-between gap-3">
                <div class="min-w-0">
                    <p class="font-bold text-slate-700 text-lg leading-tight">${esc(p.empleadoNombre)}
                        <span class="text-xs font-medium text-slate-400">${esc(p.puesto)}</span></p>
                    <p class="text-xs text-slate-500">Pagado el <b>${fmtFecha(p.fechaPago)}</b>${hora ? ' a las ' + hora : ''} · Período trabajado: ${periodo}</p>
                    <div class="flex flex-wrap gap-2 mt-2 text-[11px] font-bold">
                        <span class="bg-blue-50 text-blue-700 px-2 py-1 rounded-full">${p.diasTrabajados || 0} ${(p.diasTrabajados || 0) === 1 ? 'día' : 'días'} × ${fmtARS(p.sueldoPorDia)}</span>
                        ${p.pagoMasivo ? '<span class="bg-purple-50 text-purple-700 px-2 py-1 rounded-full"><i class="fas fa-users mr-1"></i>Pago masivo</span>' : ''}
                        ${p.sucursalNombre ? `<span class="bg-slate-100 text-slate-600 px-2 py-1 rounded-full"><i class="fas fa-store mr-1"></i>${esc(p.sucursalNombre)}</span>` : ''}
                        <span class="bg-green-50 text-green-700 px-2 py-1 rounded-full">${p.horasExtra || 0} hs extra × ${fmtARS(p.valorHoraExtra)}</span>
                        ${p.montoDescuentos ? `<span class="bg-red-50 text-red-600 px-2 py-1 rounded-full">Descuentos ${fmtARS(p.montoDescuentos)}</span>` : ''}
                    </div>
                </div>
                <div class="flex items-center gap-3 md:text-right">
                    <div>
                        <p class="text-[10px] uppercase font-bold text-slate-400">Total pagado</p>
                        <p class="text-xl font-black text-slate-800">${fmtARS(p.total)}</p>
                    </div>
                    <button onclick="imprimirRecibo('${p.id}')" class="text-[11px] bg-blue-600 text-white px-3 py-2 rounded-lg font-bold hover:bg-blue-700 transition" title="Imprimir recibo">
                        <i class="fas fa-print mr-1"></i>Recibo
                    </button>
                    <button onclick="descargarReciboImagen('${p.id}')" class="text-[11px] bg-indigo-600 text-white px-3 py-2 rounded-lg font-bold hover:bg-indigo-700 transition" title="Descargar recibo como imagen">
                        <i class="fas fa-image mr-1"></i>Imagen
                    </button>
                    <button onclick="toggleDetallePago('${p.id}')" class="text-[11px] bg-slate-100 text-slate-700 px-3 py-2 rounded-lg font-bold hover:bg-slate-200 transition">
                        <i class="fas fa-chevron-${abierto ? 'up' : 'down'} mr-1"></i>${abierto ? 'Ocultar' : 'Ver detalle'}
                    </button>
                    <button onclick="borrarPagoPersonal('${p.id}')" class="text-slate-300 hover:text-red-500 p-1" title="Borrar registro"><i class="fas fa-trash"></i></button>
                </div>
            </div>
            ${abierto ? `
            <div class="border-t bg-slate-50 p-4 space-y-3">
                <div class="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
                    <div class="bg-white border rounded-lg p-3"><p class="text-[10px] uppercase font-bold text-slate-400">Días trabajados</p>
                        <p class="font-bold text-slate-700">${p.diasTrabajados || 0} × ${fmtARS(p.sueldoPorDia)} = ${fmtARS(p.montoDias)}</p></div>
                    <div class="bg-white border rounded-lg p-3"><p class="text-[10px] uppercase font-bold text-slate-400">Horas extra</p>
                        <p class="font-bold text-slate-700">${p.horasExtra || 0} hs × ${fmtARS(p.valorHoraExtra)} = ${fmtARS(p.montoHorasExtra)}</p>
                        ${p.horasAjuste ? `<p class="text-[10px] text-amber-700">${p.horasEnDias} hs en días + ${p.horasAjuste} hs sin día asignado</p>` : ''}</div>
                    <div class="bg-white border rounded-lg p-3"><p class="text-[10px] uppercase font-bold text-slate-400">Total</p>
                        <p class="font-black text-slate-800">${fmtARS(p.montoDias)} + ${fmtARS(p.montoHorasExtra)}${p.montoDescuentos ? ` - ${fmtARS(p.montoDescuentos)}` : ''} = ${fmtARS(p.total)}</p></div>
                </div>
                <div class="overflow-x-auto">
                    <table class="w-full text-xs text-left">
                        <thead class="text-[10px] uppercase text-slate-400 font-bold">
                            <tr><th class="pb-1 pr-3">Día</th><th class="pb-1 pr-3 text-center">Trabajó</th><th class="pb-1 pr-3 text-center">Hs extra</th><th class="pb-1 pr-3 text-right">Sueldo del día</th><th class="pb-1 text-right">Monto horas</th></tr>
                        </thead>
                        <tbody>${filasDias}${filaAjuste}</tbody>
                    </table>
                </div>
                ${p.descuentos?.length ? `<div class="bg-white border rounded-lg p-3 text-xs">
                    <p class="font-bold text-slate-500 mb-1">Descuentos</p>
                    ${p.descuentos.map(d => `<div class="flex justify-between gap-3 py-0.5"><span>${fmtFecha(d.fecha)} ${esc(conceptoDesc(d))}</span><b class="text-red-600">- ${fmtARS(d.monto)}</b></div>`).join('')}
                </div>` : ''}
                <p class="text-[10px] text-slate-400">Registrado el ${p.creadoEn ? new Date(p.creadoEn).toLocaleString('es-AR') : '—'}${p.tel ? ' · Tel: ' + esc(p.tel) : ''}</p>
            </div>` : ''}
        </div>`;
    }).join('') || '<div class="bg-white rounded-lg border p-8 text-center text-slate-400 italic text-sm">Todavía no hay pagos registrados con estos filtros.</div>';
}

// app.js es un módulo: los onchange del HTML necesitan que la función esté en window
window.renderHistorialPersonal = renderHistorialPersonal;

// --- RECIBOS IMPRIMIBLES (varios por hoja A4) ---
const NOMBRE_NEGOCIO = 'Más que Burgers'; // sale en el encabezado de cada recibo

const RECIBO_CSS = `
    @page { size: A4; margin: 8mm; }
    * { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    body { margin: 0; font-family: Arial, Helvetica, sans-serif; font-size: 8.5pt; color: #111; }
    .recibo { border: 1px dashed #555; padding: 3mm 4mm; margin-bottom: 4mm; break-inside: avoid; page-break-inside: avoid; }
    .cab { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 1.5px solid #111; padding-bottom: 2mm; margin-bottom: 2mm; }
    .neg { font-size: 13pt; font-weight: 800; }
    .tit { font-size: 8pt; letter-spacing: .5px; color: #444; font-weight: 700; }
    .der { text-align: right; font-size: 8pt; line-height: 1.35; }
    .info { display: grid; grid-template-columns: 1.4fr 1fr 1fr 1.3fr; gap: 2mm; margin-bottom: 2mm; }
    .info span { display: block; font-size: 6.5pt; text-transform: uppercase; color: #666; font-weight: 700; }
    .info b { font-size: 9pt; }
    .cuerpo { display: flex; gap: 4mm; align-items: flex-start; }
    .det { flex: 1.6; border-collapse: collapse; font-size: 8pt; }
    .det th { background: #e5e7eb; text-align: left; padding: .8mm 1.5mm; font-size: 6.8pt; text-transform: uppercase; }
    .det td { padding: .7mm 1.5mm; border-bottom: .5px solid #bbb; }
    .c { text-align: center !important; }
    .r { text-align: right !important; }
    .res { flex: 1; border: 1px solid #111; padding: 2mm; }
    .lin { display: flex; justify-content: space-between; gap: 2mm; font-size: 8pt; padding: .4mm 0; }
    .lin.sub { border-bottom: .5px solid #bbb; margin-bottom: 1mm; padding-bottom: 1mm; }
    .tot { display: flex; justify-content: space-between; align-items: center; background: #111; color: #fff; padding: 1.5mm 2mm; margin-top: 1.5mm; font-size: 8pt; }
    .tot b { font-size: 13pt; }
    .conf { margin-top: 2.5mm; font-size: 8pt; }
    .firmas { display: flex; gap: 8mm; margin-top: 9mm; text-align: center; font-size: 7pt; color: #444; }
    .firmas > div { flex: 1; }
    .linea { border-top: 1px solid #111; margin-bottom: 1mm; }
`;

function reciboHTML(p) {
    const nro = String(p.id || '').slice(0, 6).toUpperCase();
    const hora = p.creadoEn ? new Date(p.creadoEn).toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit' }) : '';
    const periodo = p.desde ? (p.desde === p.hasta ? fmtFecha(p.desde) : `${fmtFecha(p.desde)} al ${fmtFecha(p.hasta)}`) : '—';
    const filas = (p.detalleDias || []).map(d => `
        <tr>
            <td>${nombreDia(d.fecha).slice(0, 3)} ${fmtFecha(d.fecha)}</td>
            <td class="c">${d.trabajo ? '<b>X</b>' : '—'}</td>
            <td class="c">${d.hs > 0 ? d.hs : '—'}</td>
            <td class="r">${fmtARS(d.montoDia)}</td>
            <td class="r">${fmtARS(d.montoHoras)}</td>
        </tr>`).join('');
    const filaAjuste = p.horasAjuste ? `
        <tr>
            <td><i>Sin día asignado (ajuste)</i></td>
            <td class="c">—</td>
            <td class="c">${p.horasAjuste}</td>
            <td class="r">${fmtARS(0)}</td>
            <td class="r">${fmtARS(p.horasAjuste * (p.valorHoraExtra || 0))}</td>
        </tr>` : '';

    return `
    <div class="recibo">
        <div class="cab">
            <div>
                <div class="neg">${esc(NOMBRE_NEGOCIO)}</div>
                <div class="tit">RECIBO DE PAGO DE PERSONAL</div>
            </div>
            <div class="der">
                <div><b>N°</b> ${esc(nro)}</div>
                <div><b>Fecha de pago:</b> ${fmtFecha(p.fechaPago)}${hora ? ' · ' + hora : ''}</div>
                ${p.pagoMasivo ? '<div>Pago masivo</div>' : ''}
            </div>
        </div>
        <div class="info">
            <div><span>Empleado</span><b>${esc(p.empleadoNombre)}</b></div>
            <div><span>Puesto</span><b>${esc(p.puesto) || '—'}</b></div>
            <div><span>Sucursal</span><b>${esc(p.sucursalNombre) || 'Sin sucursal'}</b></div>
            <div><span>Período trabajado</span><b>${periodo}</b></div>
        </div>
        <div class="cuerpo">
            <table class="det">
                <thead><tr><th>Día</th><th class="c">Trabajó</th><th class="c">Hs extra</th><th class="r">Sueldo del día</th><th class="r">Monto horas</th></tr></thead>
                <tbody>${filas}${filaAjuste}</tbody>
            </table>
            <div class="res">
                <div class="lin"><span>Días trabajados</span><b>${p.diasTrabajados || 0} × ${fmtARS(p.sueldoPorDia)}</b></div>
                <div class="lin sub"><span>Subtotal días</span><b>${fmtARS(p.montoDias)}</b></div>
                <div class="lin"><span>Horas extra</span><b>${p.horasExtra || 0} hs × ${fmtARS(p.valorHoraExtra)}</b></div>
                <div class="lin sub"><span>Subtotal horas extra</span><b>${fmtARS(p.montoHorasExtra)}</b></div>
                ${(p.descuentos || []).map(d => `<div class="lin"><span>${esc(conceptoDesc(d))} (${fmtFecha(d.fecha)})</span><b>- ${fmtARS(d.monto)}</b></div>`).join('')}
                ${p.montoDescuentos ? `<div class="lin sub"><span>Total descuentos</span><b>- ${fmtARS(p.montoDescuentos)}</b></div>` : ''}
                <div class="tot"><span>TOTAL PAGADO</span><b>${fmtARS(p.total)}</b></div>
            </div>
        </div>
        <div class="conf">Recibí de ${esc(NOMBRE_NEGOCIO)} la suma de <b>${fmtARS(p.total)}</b> en concepto de pago por los días trabajados y horas extra del período indicado${p.montoDescuentos ? ', ya aplicados los descuentos detallados' : ''}.</div>
        <div class="firmas">
            <div><div class="linea"></div>Firma del empleado</div>
            <div><div class="linea"></div>Aclaración / DNI</div>
            <div><div class="linea"></div>Firma de quien paga</div>
        </div>
    </div>`;
}

function imprimirRecibosDe(pagos) {
    if (!pagos.length) { showToast('No hay pagos para imprimir'); return; }
    const css = RECIBO_CSS;
    const html = `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><title>Recibos de pago</title><style>${css}</style></head><body>${pagos.map(reciboHTML).join('')}</body></html>`;

    const viejo = document.getElementById('frame-recibos');
    if (viejo) viejo.remove();
    const f = document.createElement('iframe');
    f.id = 'frame-recibos';
    f.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden;';
    f.onload = () => {
        try {
            f.contentWindow.focus();
            f.contentWindow.print();
        } catch (err) {
            console.error(err);
            showToast('No se pudo abrir la impresión', 'error');
        }
    };
    f.srcdoc = html;
    document.body.appendChild(f);
}

// --- DESCARGAR RECIBOS COMO IMAGEN (PNG) ---
let html2canvasPromise = null;
function cargarHtml2Canvas() {
    if (window.html2canvas) return Promise.resolve(window.html2canvas);
    if (!html2canvasPromise) {
        html2canvasPromise = new Promise((resolve, reject) => {
            const s = document.createElement('script');
            s.src = 'https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js';
            s.onload = () => resolve(window.html2canvas);
            s.onerror = () => { html2canvasPromise = null; reject(new Error('No se pudo cargar html2canvas')); };
            document.head.appendChild(s);
        });
    }
    return html2canvasPromise;
}

function crearFrameRecibos(bodyHtml) {
    return new Promise(resolve => {
        const f = document.createElement('iframe');
        f.style.cssText = 'position:fixed;left:-10000px;top:0;width:210mm;height:3000px;border:0;';
        f.onload = () => resolve(f);
        f.srcdoc = `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><style>${RECIBO_CSS} body{background:#fff;} .hoja{width:210mm;background:#fff;} .hoja .recibo:last-child{margin-bottom:0;}</style></head><body>${bodyHtml}</body></html>`;
        document.body.appendChild(f);
    });
}

function descargarDataUrl(nombre, url) {
    const a = document.createElement('a');
    a.href = url;
    a.download = nombre;
    a.click();
}

const slugNombre = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase();

// Genera una imagen por grupo de recibos. porImagen = 1 → un recibo por imagen; 3 → una hoja con 3 recibos
async function generarImagenesRecibos(pagos, porImagen, nombreBase) {
    let frame = null;
    try {
        const h2c = await cargarHtml2Canvas();
        const grupos = [];
        for (let i = 0; i < pagos.length; i += porImagen) grupos.push(pagos.slice(i, i + porImagen));
        const pad = porImagen === 1 ? '4mm' : '8mm';
        const html = grupos.map((g, i) => `<div class="hoja" id="hoja-${i}" style="padding:${pad}">${g.map(reciboHTML).join('')}</div>`).join('');
        frame = await crearFrameRecibos(html);
        const imgs = [];
        for (let i = 0; i < grupos.length; i++) {
            const el = frame.contentDocument.getElementById(`hoja-${i}`);
            const canvas = await h2c(el, { scale: 2, backgroundColor: '#ffffff' });
            imgs.push({ nombre: `${nombreBase}${grupos.length > 1 ? '-' + (i + 1) : ''}.png`, url: canvas.toDataURL('image/png') });
        }
        return imgs;
    } finally {
        if (frame) frame.remove();
    }
}

// --- VISTA PREVIA DE LA IMAGEN (con botón de descargar) ---
let imagenesVista = [];

function teclaVistaPrevia(e) {
    if (e.key === 'Escape') cerrarVistaPreviaRecibos();
}

window.cerrarVistaPreviaRecibos = function() {
    const m = document.getElementById('modal-vista-recibos');
    if (m) m.remove();
    document.removeEventListener('keydown', teclaVistaPrevia);
    imagenesVista = [];
};

window.descargarImagenVista = function(i) {
    const im = imagenesVista[i];
    if (im) descargarDataUrl(im.nombre, im.url);
};

window.descargarTodasVista = async function() {
    const total = imagenesVista.length;
    for (let i = 0; i < total; i++) {
        descargarImagenVista(i);
        if (i < total - 1) await new Promise(r => setTimeout(r, 500));
    }
    if (total) showToast(total > 1 ? `${total} imágenes descargadas` : 'Imagen descargada');
};

function mostrarVistaPreviaRecibos(imgs, titulo) {
    cerrarVistaPreviaRecibos();
    imagenesVista = imgs;
    const m = document.createElement('div');
    m.id = 'modal-vista-recibos';
    m.className = 'fixed inset-0 z-[200] bg-black/60 flex items-center justify-center p-3';
    m.onclick = (e) => { if (e.target === m) cerrarVistaPreviaRecibos(); };
    m.innerHTML = `
        <div class="bg-white rounded-xl shadow-2xl w-full max-w-3xl max-h-[92vh] flex flex-col overflow-hidden">
            <div class="flex items-center justify-between px-4 py-3 border-b">
                <h3 class="font-bold text-slate-700"><i class="fas fa-image text-indigo-600 mr-2"></i>${esc(titulo)}</h3>
                <button onclick="cerrarVistaPreviaRecibos()" class="text-slate-400 hover:text-slate-700 p-1" title="Cerrar"><i class="fas fa-times"></i></button>
            </div>
            <div class="overflow-y-auto p-4 space-y-4 bg-slate-100">
                ${imgs.map((im, i) => `
                <div class="bg-white rounded-lg shadow border overflow-hidden">
                    <img src="${im.url}" alt="Vista previa ${i + 1}" class="w-full block">
                    ${imgs.length > 1 ? `
                    <div class="flex items-center justify-between p-2 border-t text-xs">
                        <span class="font-bold text-slate-500">Hoja ${i + 1} de ${imgs.length}</span>
                        <button onclick="descargarImagenVista(${i})" class="bg-slate-100 text-slate-700 px-3 py-1.5 rounded-lg font-bold hover:bg-slate-200 transition"><i class="fas fa-download mr-1"></i>Descargar esta</button>
                    </div>` : ''}
                </div>`).join('')}
            </div>
            <div class="flex flex-col sm:flex-row gap-2 sm:justify-end px-4 py-3 border-t">
                <button onclick="cerrarVistaPreviaRecibos()" class="px-4 py-2.5 rounded-lg bg-slate-100 text-slate-600 font-bold text-sm hover:bg-slate-200 transition">Cerrar</button>
                <button onclick="descargarTodasVista()" class="px-4 py-2.5 rounded-lg bg-indigo-600 text-white font-bold text-sm hover:bg-indigo-700 transition shadow-sm">
                    <i class="fas fa-download mr-1"></i>${imgs.length > 1 ? `Descargar todas (${imgs.length})` : 'Descargar'}
                </button>
            </div>
        </div>`;
    document.body.appendChild(m);
    document.addEventListener('keydown', teclaVistaPrevia);
}

async function vistaPreviaRecibos(pagos, porImagen, nombreBase, titulo) {
    if (!pagos.length) { showToast('No hay pagos para mostrar'); return; }
    showToast('Generando vista previa...');
    try {
        const imgs = await generarImagenesRecibos(pagos, porImagen, nombreBase);
        mostrarVistaPreviaRecibos(imgs, titulo);
    } catch (err) {
        console.error(err);
        showToast('No se pudo generar la imagen. Revisá tu conexión e intentá de nuevo.', 'error');
    }
}

window.descargarReciboImagen = function(id) {
    const p = pagosPersonal.find(x => x.id === id);
    if (!p) return;
    vistaPreviaRecibos([p], 1, `recibo-${slugNombre(p.empleadoNombre)}-${p.fechaPago || getFechaOperativa()}`, `Recibo de ${p.empleadoNombre}`);
};

// Una imagen por hoja (3 recibos), con los pagos que se ven según los filtros
window.descargarImagenesHistorial = function() {
    vistaPreviaRecibos(pagosFiltrados, 3, `recibos-${getFechaOperativa()}`, 'Vista previa de los recibos');
};

window.imprimirRecibo = function(id) {
    const p = pagosPersonal.find(x => x.id === id);
    if (p) imprimirRecibosDe([p]);
};

// Imprime todos los pagos que se ven con los filtros actuales (empleado / mes / sucursal)
window.imprimirRecibosHistorial = async function() {
    const sinFiltroFecha = !document.getElementById('hp-semana').value && !document.getElementById('hp-mes').value;
    if (sinFiltroFecha && pagosFiltrados.length > 3 && !(await customConfirm({
        title: 'Imprimir todo el historial',
        text: `No elegiste semana ni mes: se van a imprimir ${pagosFiltrados.length} recibos, incluidos los viejos. Para imprimir solo una semana, elegila en el filtro de semanas.`,
        okText: 'Imprimir todos'
    }))) return;
    imprimirRecibosDe(pagosFiltrados);
};

window.exportarHistorialPersonal = function() {
    if (!pagosFiltrados.length) { showToast('No hay pagos para exportar'); return; }
    const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const cab = ['Fecha de pago', 'Empleado', 'Puesto', 'Sucursal', 'Día', 'Trabajó', 'Horas extra', 'Sueldo por día', 'Valor hora extra', 'Sueldo del día', 'Monto horas', 'Total del pago', 'Descuentos del pago', 'Detalle descuentos'];
    const desc = p => [p.montoDescuentos || 0, (p.descuentos || []).map(d => `${conceptoDesc(d)}: ${d.monto}`).join(' | ')];
    const filas = [];
    pagosFiltrados.forEach(p => {
        (p.detalleDias || []).forEach(d => filas.push([
            fmtFecha(p.fechaPago), p.empleadoNombre, p.puesto, p.sucursalNombre || 'Sin sucursal', fmtFecha(d.fecha), d.trabajo ? 'X' : '', d.hs,
            p.sueldoPorDia, p.valorHoraExtra, d.montoDia, d.montoHoras, p.total, ...desc(p)
        ]));
        if (p.horasAjuste) filas.push([
            fmtFecha(p.fechaPago), p.empleadoNombre, p.puesto, p.sucursalNombre || 'Sin sucursal', 'Sin día asignado', '', p.horasAjuste,
            p.sueldoPorDia, p.valorHoraExtra, 0, p.horasAjuste * (p.valorHoraExtra || 0), p.total, ...desc(p)
        ]);
    });
    const csv = '\ufeff' + [cab, ...filas].map(r => r.map(q).join(';')).join('\r\n');
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8;' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `historial-pagos-personal-${getFechaOperativa()}.csv`;
    a.click();
    URL.revokeObjectURL(url);
};

window.editEmpleado = function(id) {
    const emp = empleados.find(e => e.id === id);
    if (!emp) return;

    // Cambiamos el título para que el usuario sepa que está editando
    document.getElementById('modal-emp-title').innerText = "Editar empleado"; 
    
    document.getElementById('emp-index').value = id;
    document.getElementById('emp-nombre').value = emp.nombre;
    document.getElementById('emp-puesto').value = emp.puesto;
    document.getElementById('emp-sueldo').value = escribirImporte(emp.sueldo || 0);
    document.getElementById('emp-horas').value = emp.horasExtras || 0;
    document.getElementById('emp-edad').value = emp.edad || "";
    document.getElementById('emp-ingreso').value = emp.ingreso || "";
    document.getElementById('emp-tel').value = emp.tel || "";
    document.getElementById('emp-direccion').value = emp.direccion || "";
    document.getElementById('emp-vacaciones').value = emp.vacaciones || "";
    renderSucursalSelect();
    document.getElementById('emp-sucursal').value = sucursalDe(emp) || '';
    
    // Abrimos el modal sin pasar por el reset de openModal
    document.getElementById('modal-empleado').classList.remove('hidden'); 
};
window.deleteEmpleado = async function(id) {
    if(await customConfirm({ title: 'Eliminar', text: '¿Borrar empleado permanentemente?', type: 'red' })) {
        await deleteDoc(doc(window.db, "empleados", id));
    }
};

// --- PROVEEDORES ---
document.getElementById('form-proveedor').onsubmit = withSubmitGuard(
    'form-proveedor',
    document.querySelector('#modal-proveedor button[type="submit"]'),
    async (e) => {
    e.preventDefault();
    await addDoc(collection(window.db, "proveedores"), {
        nombre: document.getElementById('prov-nombre').value,
        rubro: document.getElementById('prov-rubro').value,
        tel: document.getElementById('prov-tel').value
    });
    closeModal('modal-proveedor');
    e.target.reset();
    showToast("Proveedor guardado");
});

function updateProveedoresGrid() {
    const grid = document.getElementById('grid-proveedores');
    if(!grid) return;
    const buscado = normalizar(document.getElementById('buscar-proveedor')?.value);
    const visibles = proveedores.filter(p => normalizar(`${p.nombre} ${p.rubro || ''} ${p.tel || ''}`).includes(buscado));
    grid.innerHTML = visibles.map((p) => `
        <div class="bg-white p-6 rounded-lg border shadow-sm flex justify-between items-start">
            <div><h4 class="font-bold text-lg leading-tight">${p.nombre}</h4>
            <p class="text-blue-600 text-xs font-bold uppercase mt-1 tracking-wider">${p.rubro}</p>
            <p class="text-slate-500 text-sm mt-3"><i class="fas fa-phone mr-1"></i> ${p.tel || 'S/T'}</p></div>
            <button onclick="deleteProveedor('${p.id}')" class="text-slate-300 hover:text-red-500"><i class="fas fa-times-circle"></i></button>
        </div>
    `).join('') || `<p class="col-span-3 text-center p-8 text-slate-400 italic">${buscado ? 'Ningún proveedor coincide con la búsqueda.' : 'Sin proveedores.'}</p>`;
}

window.updateProveedoresGrid = updateProveedoresGrid;
window.updateBoletasTable = updateBoletasTable;

window.deleteProveedor = async function(id) {
    if(await customConfirm({ title: 'Eliminar', text: '¿Borrar proveedor?', type: 'red' })) {
        await deleteDoc(doc(window.db, "proveedores", id));
    }
};
window.openValorHora = function() {
    document.getElementById('valor-hora-extra').value = valorHoraExtra ? escribirImporte(valorHoraExtra) : '';
    document.getElementById('modal-hora-extra').classList.remove('hidden');
};

document.getElementById('form-hora-extra').onsubmit = withSubmitGuard(
    'form-hora-extra',
    document.querySelector('#modal-hora-extra button[type="submit"]'),
    async () => {
        const valor = leerImporte(document.getElementById('valor-hora-extra').value);
        if (Number.isNaN(valor)) return showToast('Revisá el monto de la hora', 'error');
        await setDoc(doc(window.db, "config", "general"), { valorHoraExtra: valor }, { merge: true });
        closeModal('modal-hora-extra');
        showToast("Valor de hora extra actualizado");
    }
);



// --- GASTOS / BOLETAS ---
// Cada boleta guarda sus pagos en "entregas": [{ monto, fecha, archivada }]
const redondear = n => Math.round(n * 100) / 100;
const pesos = n => `$${n.toLocaleString('es-AR')}`;
const sumar = lista => redondear(lista.reduce((acc, x) => acc + x.monto, 0));
// Las boletas pagadas antes de este cambio no tienen entregas: cuentan por el total
const totalPagado = b => b.entregas?.length ? sumar(b.entregas) : (b.pagado ? b.monto : 0);
// Plata pagada que todavía no se archivó en un cierre de semana
const pagadoSemana = b => b.entregas?.length ? sumar(b.entregas.filter(x => !x.archivada)) : (b.pagado ? b.monto : 0);
const saldo = b => b.pagado ? 0 : redondear(b.monto - totalPagado(b));
window.setFilter = function(filter) {
    currentFilter = filter;
    document.querySelectorAll('.filter-btn').forEach(btn => btn.classList.remove('active-filter'));
    document.getElementById('filter-' + filter).classList.add('active-filter');
    updateBoletasTable();
};

document.getElementById('form-boleta').onsubmit = withSubmitGuard(
    'form-boleta',
    document.querySelector('#modal-boleta button[type="submit"]'),
    async (e) => {
    e.preventDefault();
    const hoy = new Date();
    const editId = e.target.dataset.editId;
    const data = {
        tipo: document.getElementById('b-tipo').value,
        proveedor: document.getElementById('b-proveedor').value,
        detalle: document.getElementById('b-detalle').value,
        monto: leerImporte(document.getElementById('b-monto').value),
        vencimiento: document.getElementById('b-vencimiento').value
    };
    if (!(data.monto > 0)) return showToast('Revisá el monto ingresado', 'error');
    if (editId) {
        const actual = boletas.find(x => x.id === editId);
        const unico = actual?.entregas?.length === 1 ? actual.entregas[0] : null;
        // Pagada de una sola vez: corregir el monto también corrige ese pago
        if (actual?.pagado && unico && !unico.archivada && unico.monto === actual.monto) {
            if (data.monto !== actual.monto) {
                if (!(await customConfirm({ title: 'Corregir pago', text: `Esta boleta ya está pagada. El pago también va a pasar de ${pesos(actual.monto)} a ${pesos(data.monto)}.`, okText: 'Corregir' }))) return;
                data.entregas = [{ ...unico, monto: data.monto }];
            }
        } else if (actual?.entregas?.length) {
            const entregado = sumar(actual.entregas);
            if (data.monto < entregado) {
                showToast(`Ya se entregaron ${pesos(entregado)}. Anulá una entrega antes de bajar el monto.`, 'error');
                return;
            }
            data.pagado = data.monto <= entregado;
        }
        await updateDoc(doc(window.db, "boletas", editId), data);
    } else {
        await addDoc(collection(window.db, "boletas"), {
            ...data,
            pagado: false, 
            mes: hoy.getMonth() + 1, 
            anio: hoy.getFullYear()
        });
    }
    closeModal('modal-boleta');
    e.target.reset();
    showToast(editId ? "Boleta actualizada" : "Gasto registrado");
});

window.editarBoleta = function(id) {
    const b = boletas.find(x => x.id === id);
    if (!b) return;
    openModal('modal-boleta');
    document.getElementById('form-boleta').dataset.editId = id;
    document.getElementById('modal-boleta-title').innerText = 'Editar boleta';

    // Si el proveedor o la categoría ya no están en la lista, se agregan para no perderlos
    const setSelect = (selectId, valor) => {
        const sel = document.getElementById(selectId);
        if (![...sel.options].some(o => o.value === valor)) sel.add(new Option(valor, valor));
        sel.value = valor;
    };
    setSelect('b-tipo', b.tipo);
    setSelect('b-proveedor', b.proveedor);
    document.getElementById('b-detalle').value = b.detalle || '';
    document.getElementById('b-monto').value = escribirImporte(b.monto);
    document.getElementById('b-vencimiento').value = b.vencimiento;
};

function updateBoletasTable() {
    const table = document.getElementById('table-boletas');
    if(!table) return;
    const hoyFormateado = getFechaOperativa();
    
    const buscado = normalizar(document.getElementById('buscar-boleta')?.value);
    let filtradas = boletas.filter(b => {
        if (buscado && !normalizar(`${b.proveedor} ${b.detalle || ''} ${b.tipo}`).includes(buscado)) return false;
        const diff = Math.ceil((new Date(b.vencimiento) - new Date(hoyFormateado)) / 86400000);
        if (currentFilter === 'pagado') return b.pagado;
        if (currentFilter === 'pendiente') return !b.pagado && diff >= 0;
        if (currentFilter === 'vencido') return !b.pagado && diff < 0;
        return true; 
    });

    table.innerHTML = filtradas.map((b) => {
        const diff = Math.ceil((new Date(b.vencimiento) - new Date(hoyFormateado)) / 86400000);
        let badge = b.pagado ? 'bg-green-100 text-green-700' : (diff < 0 ? 'bg-red-100 text-red-600' : 'bg-yellow-100 text-yellow-700');
        let text = b.pagado ? 'PAGADO' : (diff < 0 ? 'VENCIDO' : `Faltan ${diff}d`);
        const parcial = !b.pagado && totalPagado(b) > 0;
        const plazo = diff < 0 ? 'Vencido' : `Faltan ${diff}d`;
        if (parcial) { badge = 'bg-orange-100 text-orange-700'; text = 'PAGO PARCIAL'; }
        return `
            <tr class="hover:bg-slate-50 transition">
                <td class="p-4 font-bold text-xs text-slate-400 uppercase">${b.tipo}</td>
                <td class="p-4"><span class="font-bold block text-slate-700">${b.proveedor}</span><span class="text-[10px] text-slate-400 italic">${b.detalle}</span></td>
                <td class="p-4 text-slate-500">${formatDateForDisplay(b.vencimiento)}</td>
                <td class="p-4 font-bold text-slate-800">${pesos(b.monto)}${parcial ? `<span class="block text-[11px] font-medium text-green-600">Entregado ${pesos(totalPagado(b))}</span><span class="block text-[11px] font-bold text-red-600">Resta ${pesos(saldo(b))}</span>` : ''}</td>
                <td class="p-4"><span class="px-2 py-1 rounded text-[10px] font-black whitespace-nowrap ${badge}">${text}</span>${parcial ? `<span class="block mt-1 text-[10px] ${diff < 0 ? 'text-red-600 font-bold' : 'text-slate-400'}">${plazo}</span>` : ''}</td>
                <td class="p-4 text-right whitespace-nowrap">
                    ${!b.pagado ? `<button onclick="pagar('${b.id}')" class="bg-blue-600 text-white px-3 py-1 rounded text-xs shadow hover:bg-blue-700 transition">PAGAR</button>` : `<i class="fas fa-check-circle text-green-500 text-lg"></i>${b.entregas?.length ? `<button onclick="pagar('${b.id}')" class="ml-2 px-2 py-1 text-slate-400 hover:text-blue-600" title="Ver pagos" aria-label="Ver pagos"><i class="fas fa-history"></i></button>` : ''}`}
                    <button onclick="editarBoleta('${b.id}')" class="ml-3 px-2 py-1 text-slate-400 hover:text-blue-600 transition" title="Editar boleta" aria-label="Editar boleta"><i class="fas fa-pen"></i></button>
                    <button onclick="eliminarBoleta('${b.id}')" class="px-2 py-1 text-slate-400 hover:text-red-500 transition" title="Eliminar boleta" aria-label="Eliminar boleta"><i class="fas fa-trash"></i></button>
                </td>
            </tr>
        `;
    }).join('') || '<tr><td colspan="6" class="p-12 text-center text-slate-300 italic">Nada por aquí.</td></tr>';
}

let boletaEnPago = null;

function renderModalEntrega(b) {
    const resta = saldo(b);
    document.getElementById('entrega-info').innerText = `${b.proveedor}${b.detalle ? ' - ' + b.detalle : ''}`;
    document.getElementById('entrega-total').innerText = pesos(b.monto);
    document.getElementById('entrega-pagado').innerText = pesos(totalPagado(b));
    document.getElementById('entrega-resta').innerText = pesos(resta);
    document.getElementById('entrega-monto').value = resta ? escribirImporte(resta) : '';
    document.getElementById('entrega-campos').classList.toggle('hidden', b.pagado);
    document.getElementById('entrega-monto').disabled = b.pagado;
    document.getElementById('entrega-guardar').classList.toggle('hidden', b.pagado);
    document.getElementById('entrega-historial').innerHTML = (b.entregas || []).map((x, i) => `
        <div class="flex justify-between items-center bg-slate-50 px-3 py-2 rounded text-sm">
            <span class="text-slate-500">${formatDateForDisplay(x.fecha)}</span>
            <span class="font-bold text-slate-700">${pesos(x.monto)}</span>
            ${x.archivada
                ? '<span class="text-[10px] text-slate-400">Semana cerrada</span>'
                : `<button type="button" onclick="anularEntrega(${i})" class="text-slate-400 hover:text-red-500" title="Anular pago" aria-label="Anular pago"><i class="fas fa-times"></i></button>`}
        </div>`).join('');
}

window.pagar = function(id) {
    const b = boletas.find(x => x.id === id);
    if (!b) return;
    boletaEnPago = id;
    renderModalEntrega(b);
    document.getElementById('modal-entrega').classList.remove('hidden');
};

document.getElementById('form-entrega').onsubmit = withSubmitGuard(
    'form-entrega',
    document.getElementById('entrega-guardar'),
    async () => {
        const b = boletas.find(x => x.id === boletaEnPago);
        if (!b || b.pagado) return;
        const monto = redondear(leerImporte(document.getElementById('entrega-monto').value));
        if (!(monto > 0) || monto > saldo(b)) {
            showToast(`Ingresá un monto entre $1 y ${pesos(saldo(b))}`, 'error');
            return;
        }
        const entregas = [...(b.entregas || []), { monto, fecha: fechaDeHoy(), archivada: false }];
        const pagado = sumar(entregas) >= b.monto;
        await updateDoc(doc(window.db, "boletas", b.id), { entregas, pagado });
        closeModal('modal-entrega');
        showToast(pagado ? "Boleta pagada" : "Pago parcial registrado");
    });

window.anularEntrega = async function(indice) {
    const b = boletas.find(x => x.id === boletaEnPago);
    const entrega = b?.entregas?.[indice];
    if (!entrega) return;
    if (!(await customConfirm({ title: 'Anular pago', text: `¿Anular el pago de ${pesos(entrega.monto)}?`, okText: 'Anular', type: 'red' }))) return;
    try {
        const entregas = b.entregas.filter((_, i) => i !== indice);
        const pagado = sumar(entregas) >= b.monto;
        await updateDoc(doc(window.db, "boletas", b.id), { entregas, pagado });
        renderModalEntrega({ ...b, entregas, pagado });
        showToast("Pago anulado");
    } catch (err) {
        console.error(err);
        showToast("Error al anular el pago", "error");
    }
};

window.eliminarBoleta = async function(id) {
    const b = boletas.find(x => x.id === id);
    if (!b) return;
    const aviso = pagadoSemana(b) > 0 ? ` Tiene ${pesos(pagadoSemana(b))} pagados esta semana: se van a descontar del total.` : '';
    if (!(await customConfirm({
        title: 'Eliminar boleta',
        text: `¿Eliminar la boleta de ${b.proveedor} por $${b.monto.toLocaleString('es-AR')}?${aviso}`,
        okText: 'Eliminar',
        type: 'red'
    }))) return;
    try {
        await deleteDoc(doc(window.db, "boletas", id));
        showToast("Boleta eliminada");
    } catch (err) {
        console.error(err);
        showToast("Error al eliminar la boleta", "error");
    }
};

// --- DASHBOARD ---
function updateDashboard() {
    const hoy = new Date(); 
    const mesA = hoy.getMonth() + 1; 
    const anioA = hoy.getFullYear();
    const hoyF = getFechaOperativa();
    
    let stats = { vencidas: 0, porVencer: 0, pagado: 0, pendiente: 0 };
    let categorias = {};
    let proximosVencimientos = [];

    const actuales = boletas; // En sistema semanal, vemos todo lo actual
    
    actuales.forEach(b => {
        const diff = Math.ceil((new Date(b.vencimiento) - new Date(hoyF)) / 86400000);
        stats.pagado += pagadoSemana(b);
        if(!b.pagado) {
            stats.pendiente += saldo(b);
            if(diff < 0) stats.vencidas++; 
            else if(diff <= 7) {
                stats.porVencer++;
                proximosVencimientos.push({ proveedor: b.proveedor, monto: saldo(b), dias: diff });
            }
        }
        categorias[b.tipo] = (categorias[b.tipo] || 0) + pagadoSemana(b) + saldo(b);
    });

    const kpi = document.getElementById('kpi-cards');
    if(kpi) {
        kpi.innerHTML = `
            <div class="bg-white p-6 rounded-lg shadow-sm border-l-4 border-red-500"><p class="text-slate-500 text-xs font-bold uppercase">Vencidas</p><h3 class="text-3xl font-bold text-red-600 mt-1">${stats.vencidas}</h3></div>
            <div class="bg-white p-6 rounded-lg shadow-sm border-l-4 border-yellow-500"><p class="text-slate-500 text-xs font-bold uppercase">A vencer (7d)</p><h3 class="text-3xl font-bold text-yellow-600 mt-1">${stats.porVencer}</h3></div>
            <div class="bg-white p-6 rounded-lg shadow-sm border-l-4 border-green-500"><p class="text-slate-500 text-xs font-bold uppercase">Pagado Semana</p><h3 class="text-3xl font-bold text-green-600 mt-1">$${stats.pagado.toLocaleString('es-AR')}</h3></div>
            <div class="bg-white p-6 rounded-lg shadow-sm border-l-4 border-blue-500"><p class="text-slate-500 text-xs font-bold uppercase">Deuda Pendiente</p><h3 class="text-3xl font-bold text-blue-600 mt-1">$${stats.pendiente.toLocaleString('es-AR')}</h3></div>
        `;
    }

    const statusEl = document.getElementById('status-message');
    if(statusEl) {
        if(proximosVencimientos.length > 0) {
            proximosVencimientos.sort((a, b) => a.dias - b.dias);
            statusEl.innerHTML = `<div class="space-y-3">${proximosVencimientos.map(v => `
                <div class="flex justify-between items-center bg-slate-50 p-2 rounded border-l-2 border-yellow-400">
                    <div><p class="text-sm font-bold text-slate-700">${v.proveedor}</p><p class="text-[10px] text-slate-500 italic">$${v.monto.toLocaleString('es-AR')}</p></div>
                    <span class="text-[10px] font-black bg-yellow-100 text-yellow-700 px-2 py-1 rounded">FALTAN ${v.dias} DÍAS</span>
                </div>`).join('')}</div>`;
        } else {
            statusEl.innerHTML = `<p class="text-slate-400 italic text-sm text-center py-2">Sin vencimientos próximos.</p>`;
        }
    }

    const total = stats.pagado + stats.pendiente;
    const chart = document.getElementById('category-chart');
    if(chart) {
        chart.innerHTML = Object.entries(categorias).map(([cat, m]) => `
            <div><div class="flex justify-between text-xs mb-1"><span class="font-bold text-slate-500 uppercase">${cat}</span><span class="font-black">$${m.toLocaleString('es-AR')}</span></div><div class="w-full bg-slate-50 h-2 rounded-full overflow-hidden border"><div class="bg-blue-600 h-full" style="width: ${Math.min((m/total)*100, 100)}%"></div></div></div>
        `).join('') || '<p class="text-slate-300 italic text-sm">Sin movimientos.</p>';
    }
}

// --- ACTUALIZACIÓN DE VENTAS CON CÁLCULO HÍBRIDO ---
function updateVentasUI() {
    const table = document.getElementById('table-ventas');
    const totalSemanaDisplay = document.getElementById('ventas-total-mes'); // El ID sigue siendo el mismo por tu HTML
    if (!table || !totalSemanaDisplay) return;

    // 1. Ordenar y mostrar las ventas de la semana actual
    const sortedVentas = [...ventasDiarias].sort((a,b) => b.fecha.localeCompare(a.fecha));
    table.innerHTML = sortedVentas.map((v) => `
        <tr class="hover:bg-slate-50 transition">
            <td class="p-4 font-bold text-slate-700">${formatDateForDisplay(v.fecha)}</td>
            <td class="p-4 font-bold text-blue-600">$${v.monto.toLocaleString('es-AR')}</td>
            <td class="p-4 text-right space-x-3">
                <button onclick="editVenta('${v.id}')" class="text-blue-500 hover:text-blue-700"><i class="fas fa-edit"></i></button>
                <button onclick="deleteVenta('${v.id}')" class="text-red-300 hover:text-red-500"><i class="fas fa-trash"></i></button>
            </td>
        </tr>
    `).join('') || '<tr><td colspan="3" class="p-8 text-center text-slate-400 italic">No hay registros esta semana.</td></tr>';

    // 2. Calcular Total de la Semana (lo que está en la tabla)
    const totalSemana = ventasDiarias.reduce((acc, v) => acc + v.monto, 0);
    
    // 3. Calcular Total del Mes (Semana actual + Historial del mes vigente)
    const mesActual = new Date().toLocaleString('es-AR', { month: 'long' });
    const totalHistorialMes = historial
        .filter(h => h.periodo.toLowerCase().includes(mesActual.toLowerCase()))
        .reduce((acc, h) => acc + (h.totalVentas || 0), 0);
    
    const totalMesEstimado = totalSemana + totalHistorialMes;

    // 4. Mostrar ambos datos en el cuadro de acumulado
    totalSemanaDisplay.innerHTML = `
        <span class="block text-3xl font-black">$${totalSemana.toLocaleString('es-AR')}</span>
        <span class="block text-[10px] text-blue-400 mt-1 uppercase tracking-wider">Total del mes: $${totalMesEstimado.toLocaleString('es-AR')}</span>
    `;
}
let ventaEnEdicion = null;
let guardandoVenta = false;

function fechaDeHoy() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function limpiarCaja() {
    ventaEnEdicion = null;
    document.getElementById('venta-fecha').value = '';
    document.getElementById('venta-monto').value = '';
    document.getElementById('btn-cerrar-texto').innerText = 'Cerrar caja';
    document.getElementById('btn-cancelar-venta').classList.add('hidden');
}

async function handleCerrarCaja() {
    if (guardandoVenta) return;
    const fecha = document.getElementById('venta-fecha').value;
    const monto = leerImporte(document.getElementById('venta-monto').value);
    if (!fecha) return showToast("Elegí la fecha de la caja", "error");
    if (fecha > fechaDeHoy()) return showToast("La fecha no puede ser futura", "error");
    if (!monto || monto <= 0) return showToast("Monto inválido", "error");

    guardandoVenta = true;
    try {
        const editId = ventaEnEdicion;
        const existe = ventasDiarias.find(v => v.fecha === fecha && v.id !== editId);
        if (existe && !(await customConfirm({ title: 'Ya registrado', text: `Ya hay una caja del ${formatDateForDisplay(fecha)} por $${existe.monto.toLocaleString('es-AR')}. ¿Reemplazarla?`, okText: 'Reemplazar' }))) return;

        const batch = writeBatch(window.db);
        if (existe) batch.delete(doc(window.db, "ventas", existe.id));
        const ref = editId ? doc(window.db, "ventas", editId) : doc(collection(window.db, "ventas"));
        batch.set(ref, { fecha, monto });
        await batch.commit();
        limpiarCaja();
        showToast("Cierre de caja guardado");
    } catch (err) {
        console.error(err);
        showToast("Error al guardar la caja", "error");
    } finally {
        guardandoVenta = false;
    }
}

window.limpiarCaja = limpiarCaja;

window.editVenta = function(id) {
    const v = ventasDiarias.find(x => x.id === id);
    if (!v) return;
    ventaEnEdicion = id;
    document.getElementById('venta-fecha').value = v.fecha;
    document.getElementById('venta-monto').value = escribirImporte(v.monto);
    document.getElementById('btn-cerrar-texto').innerText = 'Guardar cambios';
    document.getElementById('btn-cancelar-venta').classList.remove('hidden');
    document.getElementById('venta-monto').focus();
};

window.deleteVenta = async function(id) {
    if(await customConfirm({ title: 'Eliminar', text: '¿Borrar registro?', type: 'red' })) {
        await deleteDoc(doc(window.db, "ventas", id));
    }
};

// --- FINALIZAR SEMANA ---
window.confirmarFinalizarMes = async function() {
    if(await customConfirm({ 
        title: 'Finalizar Semana', 
        text: 'Se archivarán los gastos pagados y ventas. Las tablas se vaciarán para la nueva semana.' 
    })) {
        const batch = writeBatch(window.db);
        const hoy = new Date();
        const periodo = "Semana del " + hoy.toLocaleDateString('es-AR', { day: '2-digit', month: '2-digit', year: 'numeric' });
        
        const totalGastos = redondear(boletas.reduce((acc, b) => acc + pagadoSemana(b), 0));
        const totalVentas = ventasDiarias.reduce((acc, v) => acc + v.monto, 0);

        // Copia de cada movimiento: los originales se borran al cerrar la semana
        const detalleGastos = boletas.filter(b => b.pagado || pagadoSemana(b) > 0).map(b => ({
            tipo: b.tipo || '',
            proveedor: b.proveedor || '',
            detalle: b.detalle || '',
            vencimiento: b.vencimiento || '',
            monto: b.monto,
            pagadoSemana: pagadoSemana(b),
            resta: saldo(b),
            pagos: (b.entregas || []).filter(x => !x.archivada).map(x => ({ fecha: x.fecha, monto: x.monto }))
        }));
        const detalleVentas = ventasDiarias.map(v => ({ fecha: v.fecha, monto: v.monto }))
            .sort((a, b) => a.fecha.localeCompare(b.fecha));

        const histRef = doc(collection(window.db, "historial"));
        batch.set(histRef, {
            periodo, 
            cant: boletas.filter(b => b.pagado).length,
            totalGastos, 
            totalVentas,
            detalleGastos,
            detalleVentas,
            fechaCierre: new Date().toISOString()
        });

        boletas.filter(b => b.pagado).forEach(b => batch.delete(doc(window.db, "boletas", b.id)));
        // Las parciales quedan abiertas, con sus entregas marcadas para no sumarlas dos veces
        boletas.filter(b => !b.pagado && b.entregas?.length).forEach(b => batch.update(doc(window.db, "boletas", b.id), {
            entregas: b.entregas.map(x => ({ ...x, archivada: true }))
        }));
        ventasDiarias.forEach(v => batch.delete(doc(window.db, "ventas", v.id)));

        await batch.commit();
        showToast("Semana finalizada y archivada");
    }
};

window.updateHistorialTable = function() {
    const table = document.getElementById('table-historial');
    if(!table) return;
    const queryStr = document.getElementById('history-search').value.toLowerCase();
    const filtrado = historial.filter(h => h.periodo.toLowerCase().includes(queryStr));
    
    table.innerHTML = filtrado.map(h => `
        <tr class="hover:bg-slate-50 transition text-sm">
            <td class="p-4 font-bold text-slate-700">${h.periodo}</td>
            <td class="p-4 text-slate-500 font-medium">${h.cant} boletas</td>
            <td class="p-4 font-black text-green-600">$${(h.totalVentas || 0).toLocaleString('es-AR')}</td>
            <td class="p-4 font-black text-red-600">$${(h.totalGastos || 0).toLocaleString('es-AR')}</td>
            <td class="p-4 text-right"><button onclick="verDetalleSemana('${h.id}')" class="bg-blue-50 text-blue-700 px-3 py-1.5 rounded-lg text-xs font-bold hover:bg-blue-100 transition whitespace-nowrap">Ver detalle</button></td>
        </tr>
    `).join('') || '<tr><td colspan="5" class="p-12 text-center text-slate-300 italic">No hay registros históricos.</td></tr>';
};

const escapar = t => String(t ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

window.verDetalleSemana = function(id) {
    const h = historial.find(x => x.id === id);
    if (!h) return;
    const ventas = h.totalVentas || 0;
    const gastos = h.totalGastos || 0;

    const filasGastos = (h.detalleGastos || []).map(g => `
        <li class="py-3">
            <div class="flex justify-between gap-3">
                <span class="font-bold text-slate-700">${escapar(g.proveedor)}</span>
                <span class="font-black text-red-600">${pesos(g.pagadoSemana)}</span>
            </div>
            <p class="text-xs text-slate-500">${escapar(g.tipo)}${g.detalle ? ': ' + escapar(g.detalle) : ''}</p>
            <p class="text-xs text-slate-400">Boleta de ${pesos(g.monto)}, vence ${formatDateForDisplay(g.vencimiento)}. ${g.resta > 0 ? `<b class="text-orange-600">Pago parcial, resta ${pesos(g.resta)}</b>` : '<b class="text-green-600">Pagada</b>'}</p>
            ${g.pagos.map(p => `<p class="text-xs text-slate-400">Pago del ${formatDateForDisplay(p.fecha)}: ${pesos(p.monto)}</p>`).join('')}
        </li>`).join('');

    const filasVentas = (h.detalleVentas || []).map(v => `
        <li class="py-2 flex justify-between">
            <span class="text-slate-600">${formatDateForDisplay(v.fecha)}</span>
            <span class="font-bold text-green-600">${pesos(v.monto)}</span>
        </li>`).join('');

    const lista = filas => filas ? `<ul class="divide-y divide-slate-100">${filas}</ul>` : '<p class="text-sm text-slate-400 py-2">Sin movimientos.</p>';

    document.getElementById('detalle-semana-titulo').innerText = h.periodo;
    document.getElementById('detalle-semana-cuerpo').innerHTML = `
        <dl class="space-y-1 text-sm mb-5 bg-slate-50 p-3 rounded-lg">
            <div class="flex justify-between"><dt>Ventas</dt><dd class="font-bold text-green-600">${pesos(ventas)}</dd></div>
            <div class="flex justify-between"><dt>Gastos pagados</dt><dd class="font-bold text-red-600">${pesos(gastos)}</dd></div>
            <div class="flex justify-between border-t pt-1"><dt class="font-bold">Ventas menos gastos</dt><dd class="font-black">${pesos(redondear(ventas - gastos))}</dd></div>
        </dl>
        ${h.detalleGastos
            ? `<h3 class="font-bold text-slate-700">Gastos</h3>${lista(filasGastos)}
               <h3 class="font-bold text-slate-700 mt-5">Ventas</h3>${lista(filasVentas)}`
            : '<p class="text-sm text-slate-500">Esta semana se cerró antes de que se guardara el detalle. Solo quedaron los totales.</p>'}`;
    document.getElementById('modal-detalle-semana').classList.remove('hidden');
};

window.borrarHistorialCompleto = async function() {
    if(await customConfirm({ title: 'Borrar historial', text: 'Se eliminará todo el historial permanentemente.', type: 'red' })) {
        const batch = writeBatch(window.db);
        historial.forEach(h => batch.delete(doc(window.db, "historial", h.id)));
        await batch.commit();
        showToast("Historial eliminado");
    }
};
