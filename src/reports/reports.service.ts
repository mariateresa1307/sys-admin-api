import { Injectable } from '@nestjs/common';
import { ReportFilterDto } from './dto/report-filter.dto';
import { ReporteModelGroupA, ReporteModelGroupB, ReporteModelGroupC, ReporteModelGroupD, ReportPreviewModel } from './models/report-preview.model';
import { Ticket } from 'src/ticket/entities/ticket.entity';
import { InjectRepository } from '@nestjs/typeorm';
import { MongoRepository } from 'typeorm';
import { Miscellaneous } from 'src/miscellaneous/entities/miscellaneous.entity';
import { CATEGORIA } from 'src/utils/constants/miscelanious.constants';
import { TICKET_STATUS } from 'src/utils/constants/tickets';
import { convertMinutes } from 'src/utils/minutesToHoursMinutes';
import type { Filter } from 'typeorm/driver/mongodb/typings';
import { ObjectId } from 'mongodb';
import { User } from '../users/entities/user.entity';

type TicketConTipoCliente = Omit<Ticket, 'tipoCliente'> & {
  tipoCliente: string | Miscellaneous;
};

@Injectable()
export class ReportsService {
  constructor(
    @InjectRepository(Ticket)
    private readonly ticketRepository: MongoRepository<Ticket>,
    @InjectRepository(Miscellaneous)
    private readonly miscellaneousRepository: MongoRepository<Miscellaneous>,
    @InjectRepository(User)
    private readonly userRepository: MongoRepository<User>,
  ) { }

  private extractHexId(val: any): string {
    if (!val) return '';

    // 1) String puro → ya es hex o contiene hex
    if (typeof val === 'string') {
      if (/^[0-9a-fA-F]{24}$/.test(val)) return val;
      const match = val.match(/([0-9a-fA-F]{24})/);
      return match ? match[1] : val;
    }

    // 2) Si es objeto, detectar por DUCK-TYPING (no instanceof)
    if (typeof val === 'object') {
      // ObjectId real (driver mongodb): tiene toHexString y _id
      if (typeof val.toHexString === 'function') {
        try { return val.toHexString(); } catch { }
      }

      // Binary del driver mongodb: tiene .buffer o .value
      if (val.buffer && typeof val.buffer === 'object' && typeof val.buffer.toString === 'function') {
        const hex = val.buffer.toString('hex');
        if (/^[0-9a-fA-F]{24}$/.test(hex)) return hex;
      }
      if (val.value && typeof val.value === 'object' && typeof val.value.toString === 'function') {
        const hex = val.value.toString('hex');
        if (/^[0-9a-fA-F]{24}$/.test(hex)) return hex;
      }

      // Buffer plano (Node.js)
      if (typeof Buffer !== 'undefined' && Buffer.isBuffer(val)) {
        const hex = val.toString('hex');
        if (/^[0-9a-fA-F]{24}$/.test(hex)) return hex;
      }

      // ObjectId serializado como {_bsontype: 'ObjectId', id: Buffer}
      if (val._bsontype === 'ObjectId' || val._bsontype === 'Binary') {
        if (val.id && Buffer.isBuffer(val.id)) return val.id.toString('hex');
        if (val.buffer && Buffer.isBuffer(val.buffer)) return val.buffer.toString('hex');
        if (val.value && Buffer.isBuffer(val.value)) return val.value.toString('hex');
      }

      // Objeto ya poblado con 'valor' (documento Miscellaneous)
      if (typeof val.valor === 'string') return val.valor;

      // Objeto con _id / id anidado
      if (val._id !== undefined) return this.extractHexId(val._id);
      if (val.id !== undefined) return this.extractHexId(val.id);

      // Último recurso: extraer cualquier hex de 24 del string
      const str = String(val);
      const match = str.match(/([0-9a-fA-F]{24})/);
      return match ? match[1] : str;
    }

    return String(val);
  }


  private resolveOperatorName(val: any, operadorMap: Map<string, string>): { id: string; name: string } {
    if (!val) return { id: '', name: '' };

    // Objeto poblado con datos de usuario
    if (typeof val === 'object' && val !== null &&
      (val.primerNombre || val.nombre || val.name || val.username || val.email)) {
      const name = [val.primerNombre, val.segundoNombre, val.primerApellido, val.segundoApellido]
        .filter(Boolean).join(' ').trim() || val.nombre || val.name || val.username || val.email || '';
      const id = this.extractHexId(val._id ?? val.id ?? val);
      return { id, name: name || id };
    }

    const hexId = this.extractHexId(val);

    // No es hex de 24 → ya es un nombre legible (caso cerradoPor guardado como texto)
    if (!/^[0-9a-fA-F]{24}$/.test(hexId)) {
      return { id: hexId, name: hexId };
    }

    // Es hex de 24 → buscar en mapa de usuarios
    return { id: hexId, name: operadorMap.get(hexId) || `ID: ${hexId}` };
  }
  private buildDateQuery(fechaInicio?: string, fechaFin?: string, mes?: string): any {
    let startDate: Date;
    let endDate: Date;
    let datePrefix: string | undefined;

    const VENEZUELA_OFFSET_HOURS = 4;

    if (mes) {
      const [year, month] = mes.split('-').map(Number);
      const monthPadded = month.toString().padStart(2, '0');
      datePrefix = `${year}-${monthPadded}`;

      startDate = new Date(Date.UTC(year, month - 1, 1, VENEZUELA_OFFSET_HOURS, 0, 0, 0));
      endDate = new Date(Date.UTC(year, month, 0, 23 + VENEZUELA_OFFSET_HOURS, 59, 59, 999));

    } else if (fechaInicio && fechaFin) {
      const [startYear, startMonth, startDay] = fechaInicio.split('-').map(Number);
      const [endYear, endMonth, endDay] = fechaFin.split('-').map(Number);

      startDate = new Date(Date.UTC(startYear, startMonth - 1, startDay, VENEZUELA_OFFSET_HOURS, 0, 0, 0));
      endDate = new Date(Date.UTC(endYear, endMonth - 1, endDay, 23 + VENEZUELA_OFFSET_HOURS, 59, 59, 999));

    } else {
      return {};
    }

    console.log('🔍 [buildDateQuery] Rango con zona horaria Venezuela (UTC-4):', {
      startDate: startDate.toISOString(),
      endDate: endDate.toISOString()
    });

    const startStr = startDate.toISOString();
    const endStr = endDate.toISOString();

    // ✅ FILTRO UNIFICADO: solo por horaInicioFalla (con fallback a createdAt)
    return {
      $or: [
        // 1. horaInicioFalla como Date (objeto fecha)
        { horaInicioFalla: { $gte: startDate, $lte: endDate } },
        // 2. horaInicioFalla como string con regex de prefijo (ej: "2026-12")
        ...(datePrefix ? [{ horaInicioFalla: { $type: "string", $regex: `^${datePrefix}` } }] : []),
        // 3. horaInicioFalla como string con rango ISO
        ...(!datePrefix ? [{ horaInicioFalla: { $type: "string", $gte: startStr, $lte: endStr } }] : []),
        // 4. Fallback: si no tiene horaInicioFalla, usar createdAt
        {
          $and: [
            {
              $or: [
                { horaInicioFalla: null },
                { horaInicioFalla: { $exists: false } }
              ]
            },
            { createdAt: { $gte: startDate, $lte: endDate } }
          ]
        }
      ]
    };
  }

  async getPreview(filterDto: ReportFilterDto): Promise<ReportPreviewModel | undefined> {
    const { grupo, plataforma, cliente, mes, fechaInicio, fechaFin } = filterDto;
    const query: Filter<Ticket> = {};

    // ✅ FILTRO DE FECHA UNIFICADO (Mes o Rango)
    const dateQuery = this.buildDateQuery(fechaInicio, fechaFin, mes);
    console.log('🔍 [ReportsService] dateQuery generado:', JSON.stringify(dateQuery, null, 2));


    if (Object.keys(dateQuery).length > 0) {
      Object.assign(query, dateQuery);
    }

    if (plataforma && plataforma !== 'TODAS') {
      query.networkCategory = plataforma;
    }
    if (cliente && cliente !== 'TODOS') {
      query.tipoCliente = cliente;
    }
    console.log('🔍 [ReportsService] query final:', JSON.stringify(query, null, 2));

    const tickets = await this.ticketRepository.find(query as any);
    console.log(`📊 [ReportsService] Total tickets encontrados:`, tickets.length);

    switch (grupo) {
      case 'A': return this.GrupoA(tickets, filterDto);
      case 'B': return this.GrupoB(tickets);
      case 'C': return this.GrupoC(tickets);
      case 'D': return this.GrupoD(tickets);
      default: return this.GrupoA(tickets, filterDto);
    }
  }

  // ============ GRUPO A  ============

  async GrupoA(tickets: any[], filterDto: ReportFilterDto): Promise<ReporteModelGroupA> {
    const [categoriasRed, tiposCliente] = await Promise.all([
      this.miscellaneousRepository.find({ categoria: CATEGORIA.CATEGORIA_RED }),
      this.miscellaneousRepository.find({ categoria: CATEGORIA.TIPO_CLIENTE }),
    ]);

    const categoryIds = categoriasRed.map((item) => item._id.toString());
    const tipoClienteIds = tiposCliente.map((item) => item._id.toString());
    const incidentesPorPlataforma = tickets.filter(t => categoryIds.includes(String(t.networkCategory))).length;
    const incidentesPorServicio = tickets.filter(t => tipoClienteIds.includes(String(t.tipoCliente))).length;
    const totalTickets = tickets.length;
    const ticketsConMttr = tickets.filter(t => t.mttrTotal && t.mttrTotal > 0);

    const [mttrByCategory, mttrTipoCliente] = await Promise.all([
      this.aggregateAverageMttrByField('networkCategory', categoryIds, {
        _id: { $in: ticketsConMttr.map(t => t._id) }
      }),
      this.aggregateAverageMttrByField('tipoCliente', tipoClienteIds, {
        _id: { $in: ticketsConMttr.map(t => t._id) }
      }),
    ]);

    const ticketsResueltosSoporte = tickets.filter(t => {
      const escaladoA = (t.escaladoA || '').toString().trim().toUpperCase();
      return escaladoA === 'NO' || escaladoA === '' || !t.escaladoA;
    }).length;

    const ticketsEscaladosUnidad = tickets.filter(t => {
      const escaladoA = (t.escaladoA || '').toString().trim().toUpperCase();
      return escaladoA === 'SI' || (escaladoA !== '' && escaladoA !== 'NO');
    }).length;
    const incidentesPorTipo = this.countByTipoIncidencia(tickets);

    const fallasResueltasEnSoporte = totalTickets > 0
      ? Math.round((ticketsResueltosSoporte / totalTickets) * 10000) / 100
      : 0;

    const mttrPlataforma = this.mapMttrByMiscellaneous(categoriasRed, mttrByCategory);
    const mttrServicio = this.mapMttrByMiscellaneous(tiposCliente, mttrTipoCliente);

    // MTTR Tiempo Medio Plataforma (formateado como Xh Ym)
    const totalMttrPlataforma = ticketsConMttr.filter(t => t.networkCategory).reduce((sum, t) => sum + (t.mttrTotal || 0), 0);
    const avgMttrPlataformaMinutos = ticketsConMttr.filter(t => t.networkCategory).length > 0
      ? Math.round(totalMttrPlataforma / ticketsConMttr.filter(t => t.networkCategory).length)
      : 0;
    const mttrPlataformaFormateado = `${Math.floor(avgMttrPlataformaMinutos / 60)}h ${avgMttrPlataformaMinutos % 60}m`;

    // MTTR Tiempo Medio Servicio (formateado como Xh Ym)
    const totalMttrServicio = ticketsConMttr.filter(t => t.tipoCliente).reduce((sum, t) => sum + (t.mttrTotal || 0), 0);
    const avgMttrServicioMinutos = ticketsConMttr.filter(t => t.tipoCliente).length > 0
      ? Math.round(totalMttrServicio / ticketsConMttr.filter(t => t.tipoCliente).length)
      : 0;
    const mttrServicioFormateado = `${Math.floor(avgMttrServicioMinutos / 60)}h ${avgMttrServicioMinutos % 60}m`;

    // ✅ Resolver IDs de misceláneos a nombres legibles
    const miscAll = await this.miscellaneousRepository.find();
    const miscMap = new Map<string, string>();
    miscAll.forEach(m => miscMap.set(m._id.toString(), m.valor));

    // ✅ Resolver IDs de operadores a nombres completos
    const operadores = await this.userRepository.find();
    const operadorMap = new Map<string, string>();
    operadores.forEach(u => {
      const userId = u._id?.toString();
      if (!userId) return;
      const nombreCompleto = [
        (u as any).primerNombre, (u as any).segundoNombre, (u as any).primerApellido, (u as any).segundoApellido
      ].filter(Boolean).join(' ').trim() || (u as any).nombre || (u as any).username || (u as any).email || 'Usuario Desconocido';
      operadorMap.set(userId, nombreCompleto);
    });

    const getIdString = (val: any): string => {
      if (!val) return '';
      if (typeof val === 'object' && val.toString) return val.toString().trim();
      return String(val).trim();
    };

    const ticketsDetalle = tickets.map(t => {
      const opRespId = getIdString((t as any).operatorResponsable || t.operador);
      const opAsigId = getIdString((t as any).operatorAsignado);

      return {
        caseNumber: t.caseNumber || t.numeroTicket || '',
        tipoIncidencia: Array.isArray((t as any).incidentType) ? (t as any).incidentType[0] : ((t as any).incidentType || t.tipoIncidencia || ''),
        networkCategory: miscMap.get(String(t.networkCategory)) || t.networkCategory || '',
        tipoCliente: miscMap.get(String(t.tipoCliente)) || t.tipoCliente || '',
        city: miscMap.get(String((t as any).city)) || (t as any).city || '',
        estado: (t as any).estado || '',
        horaInicioFalla: (t as any).horaInicioFalla || t.createdAt,
        horaCierre: (t as any).horaCierreFalla || (t as any).horaCierre || (t as any).closedAt || t.updatedAt,
        duracion: t.mttrTotal ? `${Math.floor(t.mttrTotal / 60)}h ${t.mttrTotal % 60}m` : '0h 0m',
        causaRaiz: miscMap.get(String((t as any).causaRaiz)) || (t as any).causaRaiz || '',
        solucionCaso: miscMap.get(String((t as any).SolucionCaso)) || (t as any).SolucionCaso || '',
        operadorResponsable: operadorMap.get(opRespId) || (opRespId ? `ID: ${opRespId}` : 'N/A'),
        operadorAsignado: opAsigId ? (operadorMap.get(opAsigId) || `ID: ${opAsigId}`) : '',
      };
    });

    return {
      cards: [
        { title: 'Incidentes por plataforma', value: `${incidentesPorPlataforma}`, color: '#4287f5', subtitle: 'Categoria de red' },
        { title: 'Incidentes por servicio', value: `${incidentesPorServicio}`, color: '#7542f5', subtitle: 'Tipo cliente' },
        {
          title: '% fallas resueltas en Soporte',
          value: `${fallasResueltasEnSoporte}%`,
          color: '#bf42f5',
          subtitle: `Resueltas: ${ticketsResueltosSoporte} | Escaladas: ${ticketsEscaladosUnidad}`
        },
        { title: 'Incidencias Puntuales', value: `${incidentesPorTipo.PUNTUAL}`, color: '#42f5a8', subtitle: 'Tipo: Puntual' },
        { title: 'Incidencias Masivas', value: `${incidentesPorTipo.MASIVA}`, color: '#f54242', subtitle: 'Tipo: Masiva' },
        { title: 'Ventana de Mantenimiento', value: `${incidentesPorTipo.MANTENIMIENTO}`, color: '#f5a842', subtitle: 'Tipo: Mantenimiento' },
        { title: 'Total Tickets', value: `${totalTickets}`, color: '#f5a842', subtitle: 'Totales en el período' },
        {
          title: 'MTTR Tiempo Medio Plataforma',
          value: mttrPlataformaFormateado,
          color: '#0288d1',
          subtitle: `Basado en ${ticketsConMttr.filter(t => t.networkCategory).length} tickets`
        },
        {
          title: 'MTTR Tiempo Medio Servicio',
          value: mttrServicioFormateado,
          color: '#7b1fa2',
          subtitle: `Basado en ${ticketsConMttr.filter(t => t.tipoCliente).length} tickets`
        },
      ],
      mttrPlataforma,
      mttrServicio,
      totalTickets,
      ticketsResueltosSoporte,
      ticketsEscaladosUnidad,
      ticketsDetalle,
    } as ReporteModelGroupA;
  }

  async getTicketsForExport(filterDto: ReportFilterDto): Promise<any[]> {
    const { plataforma, cliente, mes, fechaInicio, fechaFin, grupo } = filterDto;

    const query: any = {};

    if (grupo !== 'C') {
      query.status = TICKET_STATUS.CERRADO;
      query.afectacion = true;
    }

    console.log('📊 [Export] Filtros recibidos:', filterDto);

    const dateQuery = this.buildDateQuery(fechaInicio, fechaFin, mes);
    if (Object.keys(dateQuery).length > 0) {
      Object.assign(query, dateQuery);
    }

    if (plataforma && plataforma !== 'TODAS') {
      query.networkCategory = plataforma;
    }
    if (cliente && cliente !== 'TODOS') {
      query.tipoCliente = cliente;
    }

    const tickets = await this.ticketRepository.find(query as any);
    console.log(`📊 [Export] Tickets encontrados en BD (Grupo ${grupo}):`, tickets.length);

    return tickets;
  }


  // ============ GRUPO B  ============

  async GrupoB(tickets: Array<Ticket>): Promise<ReporteModelGroupB> {
    try {
      console.log('📊 [GrupoB] Iniciando procesamiento. Tickets totales:', tickets.length);

      const ticketLength = tickets.length;
      const cerrados = tickets.filter(t => t.status === TICKET_STATUS.CERRADO);
      const ahora = Date.now();
      const ultimos30 = cerrados.filter(t => {
        const fechaCierre = (t as any).closedAt || t.updatedAt;
        return fechaCierre && (ahora - new Date(fechaCierre).getTime() <= 30 * 24 * 60 * 60 * 1000);
      });

      const tipoClienteIdsSet = new Set<string>();
      tickets.forEach(ticket => {
        const tc = String(ticket.tipoCliente);
        if (tc && tc.length === 24 && /^[0-9a-fA-F]{24}$/.test(tc)) {
          tipoClienteIdsSet.add(tc);
        }
      });

      const tipoClienteIds = Array.from(tipoClienteIdsSet).map((id) => new ObjectId(id));
      const tipoClientes = tipoClienteIds.length > 0
        ? await this.miscellaneousRepository.find({ _id: { $in: tipoClienteIds } })
        : [];

      const causaRaizIdsSet = new Set<string>();
      tickets.forEach(ticket => {
        const cr = String((ticket as any).causaRaiz);
        if (cr && cr.length === 24 && /^[0-9a-fA-F]{24}$/.test(cr)) {
          causaRaizIdsSet.add(cr);
        }
      });

      const causaRaizIds = Array.from(causaRaizIdsSet).map((id) => new ObjectId(id));
      const causasRaiz = causaRaizIds.length > 0
        ? await this.miscellaneousRepository.find({ _id: { $in: causaRaizIds } })
        : [];

      const tiempoPorServicios = this.obtenerTiempoPromedioPorServicio(tickets);
      const fallasRecurrentesRaw = this.calcularFallasRecurrentes(ultimos30);

      const fallasRecurrentes = fallasRecurrentesRaw.map(falla => ({
        servicio: tipoClientes.find(tc => tc._id.toString() === falla.servicio)?.valor || falla.servicio,
        causaRaiz: causasRaiz.find(cr => cr._id.toString() === falla.causaRaiz)?.valor || falla.causaRaiz,
        cantidad: falla.cantidad,
      }));

      const totalRecurrentes = fallasRecurrentes.reduce((sum, r) => sum + r.cantidad, 0);
      const tasaRecurrentes = ticketLength > 0 ? Math.round((totalRecurrentes / ticketLength) * 10000) / 100 : 0;

      let tiempoPoServiciosTotal = 0;
      tiempoPorServicios.forEach((tiempoServicio) => {
        tiempoPoServiciosTotal += tiempoServicio.value;
      });

      const hoursMinutes = convertMinutes(tiempoPoServiciosTotal / tiempoPorServicios.length);
      let hoursMinutesString = hoursMinutes.hours > 0 ? `${hoursMinutes.hours} horas ` : '';
      hoursMinutesString += `${hoursMinutes.minutes} minutos`;

      const ticketsDetalle = tickets.map(t => {
        const ticket = t as any;
        const tipoClienteNombre = tipoClientes.find(tc => tc._id.toString() === String(t.tipoCliente))?.valor || String(t.tipoCliente);
        const causaRaizNombre = causasRaiz.find(cr => cr._id.toString() === String(ticket.causaRaiz))?.valor || String(ticket.causaRaiz);

        const horas = t.mttrTotal ? Math.floor(t.mttrTotal / 60) : 0;
        const mins = t.mttrTotal ? Math.round(t.mttrTotal % 60) : 0;
        const duracion = t.mttrTotal ? `${horas}h ${mins}m` : '0h 0m';

        return {
          caseNumber: t.caseNumber || ticket.numeroTicket || '',
          tipoIncidencia: Array.isArray(ticket.incidentType) ? ticket.incidentType[0] : (ticket.incidentType || ticket.tipoIncidencia || ''),
          networkCategory: t.networkCategory || '',
          tipoCliente: tipoClienteNombre,
          horaInicioFalla: ticket.horaInicioFalla || t.createdAt,
          horaCierre: ticket.horaCierreFalla || ticket.closedAt || t.updatedAt,
          duracion: duracion,
          causaRaiz: causaRaizNombre,
          solucionCaso: ticket.SolucionCaso || '',
          operadorResponsable: ticket.operatorResponsable || t.operador || '',
        };
      });

      console.log('📊 [GrupoB] Tickets detallados generados para exportación:', ticketsDetalle.length);

      return {
        cards: [
          { title: 'Tiempo promedio por servicio', value: `${hoursMinutesString}`, color: '#4287f5', subtitle: 'Promedio MTTR' },
          { title: 'Fallas recurrentes', value: `${fallasRecurrentes.length}`, color: '#f54242', subtitle: 'Últimos 30 días' },
          { title: 'Tasa de recurrencia', value: `${tasaRecurrentes}%`, color: '#f5a842', subtitle: 'Misma causa raíz' },
        ],
        fallasRecurrentes,
        tiempoPorServicio: tiempoPorServicios.map((tiempoPorServicio) => ({
          ...tiempoPorServicio,
          title: tipoClientes.find((tipoClient) => tipoClient._id.toString() === tiempoPorServicio.title)?.valor || tiempoPorServicio.title,
        })),
        incidentesRecurrentes: [],
        totalTickets: ticketLength,
        ticketsDetalle,
      };
    } catch (error) {
      console.error('❌ [GrupoB] ERROR CRÍTICO:', error);
      throw error;
    }
  }

  // ============ GRUPO C — POR OPERADOR (TODOS LOS TICKETS) ============
  async GrupoC(tickets: any[]): Promise<ReporteModelGroupC> {
    try {
      console.log('📊 [GrupoC] Iniciando procesamiento. Tickets TOTALES recibidos:', tickets.length);
      const todosLosTickets = tickets;

      // ============================================
      // 1. FILTRO POR TURNO
      // ============================================
      const recibidosDia = todosLosTickets.filter(t => {
        const fecha = new Date((t as any).horaInicioFalla || t.createdAt);
        return fecha.getHours() >= 7 && fecha.getHours() < 19;
      });
      const recibidosNoche = todosLosTickets.filter(t => {
        const fecha = new Date((t as any).horaInicioFalla || t.createdAt);
        return fecha.getHours() < 7 || fecha.getHours() >= 19;
      });
      const cerradosDia = todosLosTickets.filter(t =>
        (t.status === TICKET_STATUS.CERRADO || t.status === 'CERRADO') &&
        this.esTurnoDiurno(new Date((t as any).closedAt || t.updatedAt || t.createdAt))
      );
      const cerradosNoche = todosLosTickets.filter(t =>
        (t.status === TICKET_STATUS.CERRADO || t.status === 'CERRADO') &&
        !this.esTurnoDiurno(new Date((t as any).closedAt || t.updatedAt || t.createdAt))
      );

      // ============================================
      // 2. TASAS
      // ============================================
      const tasaRotacionDiurna = recibidosDia.length > 0
        ? Math.round((cerradosDia.length / recibidosDia.length) * 10000) / 100 : 0;
      const tasaRotacionNocturna = recibidosNoche.length > 0
        ? Math.round((cerradosNoche.length / recibidosNoche.length) * 10000) / 100 : 0;
      const totalRecibidosTurno = recibidosDia.length + recibidosNoche.length;
      const totalCerradosTurno = cerradosDia.length + cerradosNoche.length;
      const eficienciaCierre = totalRecibidosTurno > 0
        ? Math.round((totalCerradosTurno / totalRecibidosTurno) * 10000) / 100 : 0;

      // ============================================
      // 3. RECOLECCIÓN DE IDs DE OPERADORES
      // ============================================
      const operadorIdsSet = new Set<string>();
      todosLosTickets.forEach(t => {
        [t.operatorResponsable, (t as any).operador, t.operatorAsignado, (t as any).cerradoPor]
          .forEach(v => {
            const hex = this.extractHexId(v);
            if (/^[0-9a-fA-F]{24}$/.test(hex)) operadorIdsSet.add(hex);
          });

        // ✅ NUEVO: recolectar IDs del historial de asignaciones
        const historial = (t as any).historialAsignaciones || [];
        historial.forEach((h: any) => {
          const hex = this.extractHexId(h.operadorId) || this.extractHexId(h.operadorNombre);
          if (/^[0-9a-fA-F]{24}$/.test(hex)) operadorIdsSet.add(hex);
        });
      });

      const validObjectIds = Array.from(operadorIdsSet).map(id => new ObjectId(id));
      const operadoresDB = validObjectIds.length > 0
        ? await this.userRepository.find({ _id: { $in: validObjectIds } })
        : [];

      // ============================================
      // 4. MAPA DE NOMBRES DE OPERADORES
      // ============================================
      const operadorMap = new Map<string, string>();
      operadoresDB.forEach(u => {
        const userId = u._id?.toString();
        if (!userId) return;
        const nombreCompleto = [
          (u as any).primerNombre, (u as any).segundoNombre,
          (u as any).primerApellido, (u as any).segundoApellido
        ].filter(Boolean).join(' ').trim() ||
          (u as any).nombre || (u as any).username || (u as any).email || 'Usuario Desconocido';
        operadorMap.set(userId, nombreCompleto);
      });

      // ============================================
      // 5. ESTRUCTURA DE CONTEO
      // ============================================
      interface OperadorStats {
        name: string;
        cantidad: number;
        total: number;
        comoResponsable: number;
        comoAsignado: number;
        cerrados: number;
        holds: number;
        porMedioEscalamiento: Record<string, number>;
      }
      const ticketsPorOperadorMap = new Map<string, OperadorStats>();

      const getOrCreateStats = (opName: string): OperadorStats | null => {
        if (!opName || opName === 'undefined' || opName === 'null') return null;
        if (!ticketsPorOperadorMap.has(opName)) {
          ticketsPorOperadorMap.set(opName, {
            name: opName, cantidad: 0, total: 0,
            comoResponsable: 0, comoAsignado: 0, cerrados: 0, holds: 0, porMedioEscalamiento: {},
          });
        }
        return ticketsPorOperadorMap.get(opName)!;
      };

      // ============================================
      // 6. CONTEO PRINCIPAL (usando resolveOperatorName)
      // ============================================
      todosLosTickets.forEach(t => {
        const resp = this.resolveOperatorName(t.operatorResponsable ?? (t as any).operador, operadorMap);
        const asig = this.resolveOperatorName((t as any).operatorAsignado, operadorMap);
        const closer = this.resolveOperatorName((t as any).cerradoPor, operadorMap);
        const escaladoPor = String((t as any).escaladoPor || '').trim();
        const isCerrado = (t.status === TICKET_STATUS.CERRADO || t.status === 'CERRADO');

        if (resp.name) {
          const stats = getOrCreateStats(resp.name);
          if (stats) {
            stats.cantidad += 1;
            stats.total += 1;
            stats.comoResponsable += 1;
            if (escaladoPor) {
              const k = escaladoPor.toUpperCase();
              stats.porMedioEscalamiento[k] = (stats.porMedioEscalamiento[k] || 0) + 1;
            }
          }
        }
        if (asig.name && asig.name !== resp.name) {
          const stats = getOrCreateStats(asig.name);
          if (stats) {
            stats.cantidad += 1;
            stats.total += 1;
            stats.comoAsignado += 1;
          }
        }
        if (isCerrado && closer.name && closer.name !== 'SYSTEM') {
          const stats = getOrCreateStats(closer.name);
          if (stats) stats.cerrados += 1;
        }
        if (t.status === TICKET_STATUS.HOLD) {
          const holdById = this.extractHexId((t as any).holdBy);
          if (holdById) {
            const holdByName = operadorMap.get(holdById);
            if (holdByName) {
              const stats = getOrCreateStats(holdByName);
              if (stats) stats.holds += 1;
            }
          }
        }
      });

      // ============================================
      // 7. ORDENAMIENTO Y MÉTRICAS
      // ============================================
      const ticketsPorOperador = Array.from(ticketsPorOperadorMap.values())
        .sort((a, b) => b.total - a.total);
      const operadoresUnicos = ticketsPorOperador.length || 1;
      const promedioPorOperador = todosLosTickets.length > 0
        ? Math.round((todosLosTickets.length / operadoresUnicos) * 100) / 100 : 0;
      const totalTicketsCerrados = todosLosTickets.filter(
        t => t.status === TICKET_STATUS.CERRADO || t.status === 'CERRADO'
      ).length;
      const totalTicketsActivos = todosLosTickets.filter(
        t => t.status !== TICKET_STATUS.CERRADO && t.status !== 'CERRADO'
      ).length;
      const totalTicketsGeneral = todosLosTickets.length;
      const ticketsDia = todosLosTickets.filter(t => {
        const fecha = new Date((t as any).horaInicioFalla || t.createdAt);
        return this.esTurnoDiurno(fecha);
      }).length;
      const ticketsNoche = todosLosTickets.filter(t => {
        const fecha = new Date((t as any).horaInicioFalla || t.createdAt);
        return !this.esTurnoDiurno(fecha);
      }).length;

      // ============================================
      // 8. DETALLE PARA EXPORTACIÓN
      // ============================================
      const miscAll = await this.miscellaneousRepository.find();
      const miscMap = new Map<string, string>();
      miscAll.forEach(m => {
        const hexId = this.extractHexId(m._id);
        miscMap.set(hexId, m.valor);
      });

      const ticketsDetalle = todosLosTickets.map(t => {
        const resp = this.resolveOperatorName(t.operatorResponsable ?? (t as any).operador, operadorMap);
        const asig = this.resolveOperatorName((t as any).operatorAsignado, operadorMap);
        const closer = this.resolveOperatorName((t as any).cerradoPor, operadorMap);

        const fechaCierre = new Date((t as any).closedAt || t.updatedAt || t.createdAt);
        const turno = this.esTurnoDiurno(fechaCierre) ? 'Diurno (7am-7pm)' : 'Nocturno (7pm-7am)';
        const horas = t.mttrTotal ? Math.floor(t.mttrTotal / 60) : 0;
        const mins = t.mttrTotal ? Math.round(t.mttrTotal % 60) : 0;

        interface HistorialAsignacion {
          operadorId?: string;
          operadorNombre?: string;
          desde?: string | Date;
          hasta?: string | Date;
          duracionMinutos: number;
        }

        const historial: HistorialAsignacion[] = ((t as any).historialAsignaciones || []) as HistorialAsignacion[];
        const tiempoTotalAsignado: number = t.tiempoAsignadoOperador || 0;
        const tiempoAsignadoActual: number = historial
          .filter((h: HistorialAsignacion) => h.operadorId === asig.id || h.operadorNombre === asig.name)
          .reduce((sum: number, h: HistorialAsignacion) => sum + (h.duracionMinutos || 0), 0);


        let tiempoEnCurso = 0;
        if (asig.name && t.operatorAsignado === asig.id && t.fechaAsignacionOpA) {
          const ahora = new Date();
          tiempoEnCurso = Math.max(
            0,
            Math.round((ahora.getTime() - new Date(t.fechaAsignacionOpA).getTime()) / 60000)
          );
        }

        const tiempoOperadorActual = tiempoAsignadoActual + tiempoEnCurso;


        const historialFormateado = historial.map((h: any) => {
          const idHex = this.extractHexId(h.operadorId);
          const nombreHex = this.extractHexId(h.operadorNombre);

          const nombre =
            operadorMap.get(idHex) ||
            (nombreHex && /^[0-9a-fA-F]{24}$/.test(nombreHex) ? operadorMap.get(nombreHex) : null) ||
            (h.operadorNombre && !/^[0-9a-fA-F]{24}$/.test(h.operadorNombre) ? h.operadorNombre : '') ||
            (idHex ? `ID: ${idHex}` : 'Desconocido');

          return {
            operador: nombre,
            desde: h.desde,
            hasta: h.hasta,
            duracion: h.duracionMinutos,
            duracionFormateada: `${Math.floor(h.duracionMinutos / 60)}h ${h.duracionMinutos % 60}m`,
          };
        });

        const resolveTipoCliente = (val: any): string => {
          if (!val) return '';
          if (typeof val === 'object' && val !== null && val.valor) return val.valor;
          if (Array.isArray(val)) {
            return val.map(v => {
              if (typeof v === 'object' && v !== null && v.valor) return v.valor;
              const hexId = this.extractHexId(v);
              return miscMap.get(hexId) || hexId;
            }).filter(Boolean).join(', ');
          }
          const hexId = this.extractHexId(val);
          return miscMap.get(hexId) || hexId;
        };

        const resolveNetworkCategory = (val: any): string => {
          if (!val) return '';
          if (typeof val === 'object' && val !== null && val.valor) return val.valor;
          const hexId = this.extractHexId(val);
          return miscMap.get(hexId) || hexId;
        };

        return {
          caseNumber: t.caseNumber || (t as any).numeroTicket || '',
          tipoIncidencia: Array.isArray((t as any).incidentType)
            ? (t as any).incidentType[0] : ((t as any).incidentType || ''),
          networkCategory: resolveNetworkCategory(t.networkCategory),
          tipoCliente: resolveTipoCliente(t.tipoCliente),
          status: t.status || 'N/A',
          escaladoPor: String((t as any).escaladoPor || '').trim(),
          //tiempoAsignadoOperador: tiempoOperadorActual,  
          tiempoTotalAsignado: tiempoTotalAsignado,
          historialAsignaciones: historialFormateado,
          tiempoAsignadoOperador: t.tiempoAsignadoOperador || 0,
          horaInicioFalla: (t as any).horaInicioFalla || t.createdAt,
          horaCierre: (t as any).horaCierreFalla || (t as any).closedAt || t.updatedAt,
          duracion: t.mttrTotal ? `${horas}h ${mins}m` : '0h 0m',
          operadorResponsable: resp.name || 'N/A',
          operadorAsignado: asig.name || '',
          operadorCierre: closer.name || 'N/A',
          turno: turno,
        };
      });

      // ============================================
      // 9. RETORNO
      // ============================================
      return {
        cards: [
          { title: 'Tasa rotación diurna', value: `${tasaRotacionDiurna}%`, subtitle: `Turno 7am-7pm (total ${recibidosDia.length} tickets)`, color: '#42f5a8' },
          { title: 'Tasa rotación nocturna', value: `${tasaRotacionNocturna}%`, subtitle: `Turno 7pm-7am (total ${recibidosNoche.length} tickets)`, color: '#4287f5' },
          { title: 'Eficiencia de cierre', value: `${eficienciaCierre}%`, subtitle: `Total (${totalCerradosTurno} de ${totalRecibidosTurno} tickets)`, color: '#42f5d4' },
        ],
        ticketsPorOperador,
        promedioPorOperador,
        cantidadOperadores: operadoresUnicos,
        ticketsDetalle,
        totalTicketsCerrados,
        totalTicketsActivos,
        totalTicketsGeneral,
        ticketsDia,
        ticketsNoche,
        recibidosDia: recibidosDia.length,
        recibidosNoche: recibidosNoche.length,
        cerradosDia: cerradosDia.length,
        cerradosNoche: cerradosNoche.length,
        totalHolds: todosLosTickets.filter(t => t.status === TICKET_STATUS.HOLD).length,

      };
    } catch (error) {
      console.error('❌ [GrupoC] ERROR CRÍTICO:', error);
      throw error;
    }
  }


  // ============ GRUPO D ============

  async GrupoD(tickets: any[]): Promise<ReporteModelGroupD> {
    try {
      console.log('📊 [GrupoD] === INICIO PROCESAMIENTO ===');
      console.log('📊 [GrupoD] Tickets totales recibidos:', tickets.length);

      const tipoClienteIdsSet = new Set<string>();
      let sinServicioCount = 0;

      tickets.forEach(t => {
        const tc = String(t.tipoCliente || '').trim();
        if (!tc || tc === 'SIN_SERVICIO' || !/^[0-9a-fA-F]{24}$/.test(tc)) {
          sinServicioCount++;
        } else {
          tipoClienteIdsSet.add(tc);
        }
      });

      console.log(`️ [GrupoD] Tickets SIN SERVICIO válido: ${sinServicioCount}`);

      const tipoClienteIds = Array.from(tipoClienteIdsSet).map(id => new ObjectId(id));
      const tipoClientes = tipoClienteIds.length > 0
        ? await this.miscellaneousRepository.find({ _id: { $in: tipoClienteIds } })
        : [];

      const tipoClienteMap = new Map<string, string>();
      tipoClientes.forEach(tc => {
        tipoClienteMap.set(tc._id.toString(), tc.valor);
      });

      const incidentesMayores = tickets.filter(t => {
        const rawTipo = t.incidentType || t.tipoIncidencia || '';
        const tipoIncidencia = String(rawTipo).toUpperCase();

        const esMasiva = tipoIncidencia.includes('MASIVA');
        const esFallaPlataforma = (t as any).fallaPlataforma === true ||
          (t as any).granImpacto === true ||
          tipoIncidencia.includes('PLATAFORMA');

        return esMasiva || esFallaPlataforma;
      });

      console.log('📊 [GrupoD] Incidentes mayores encontrados:', incidentesMayores.length);

      const incidentesPorMesMap = new Map<string, {
        total: number;
        masivas: number;
        banca: number;
        carrier: number;
        corporativo: number;
        otros: number;
        tickets: string[]
      }>();

      tickets.forEach(t => {
        const d = new Date(t.createdAt);
        const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;

        const rawTipo = t.incidentType || t.tipoIncidencia || '';
        const tipoIncidencia = String(rawTipo).toUpperCase();
        const tipoClienteId = String(t.tipoCliente || '');
        const tipoClienteNombre = tipoClienteMap.get(tipoClienteId) || '';

        const esMasiva = tipoIncidencia.includes('MASIVA');
        const esBanca = tipoClienteNombre.toUpperCase().includes('BANCA');
        const esCarrier = tipoClienteNombre.toUpperCase().includes('CARRIER');
        const esCorporativo = tipoClienteNombre.toUpperCase().includes('CORPORATIVO');

        if (!incidentesPorMesMap.has(key)) {
          incidentesPorMesMap.set(key, {
            total: 0,
            masivas: 0,
            banca: 0,
            carrier: 0,
            corporativo: 0,
            otros: 0,
            tickets: []
          });
        }

        const mesData = incidentesPorMesMap.get(key)!;
        mesData.total += 1;

        if (esMasiva) {
          mesData.masivas += 1;
        } else if (esBanca) {
          mesData.banca += 1;
        } else if (esCarrier) {
          mesData.carrier += 1;
        } else if (esCorporativo) {
          mesData.corporativo += 1;
        } else {
          mesData.otros += 1;
        }

        mesData.tickets.push(t.caseNumber || t.numeroTicket || '');
      });

      const incidentesPorMes = Array.from(incidentesPorMesMap.entries())
        .map(([mes, data]) => ({
          mes,
          cantidad: data.total,
          masivas: data.masivas,
          banca: data.banca,
          carrier: data.carrier,
          corporativo: data.corporativo,
          otros: data.otros,
          tickets: data.tickets.join(', ') || `${data.total} incidente(s)`
        }))
        .sort((a, b) => a.mes.localeCompare(b.mes));

      console.log('📊 [GrupoD] Incidentes por mes (TODOS los tickets):', incidentesPorMes);

      const escalados = tickets.filter(t => {
        const tieneEscaladoA = t.escaladoA && String(t.escaladoA).trim().length > 0;
        const tieneHoraEscalamiento = (t as any).horaEscalamiento || (t as any).escaladoEnviadoA || (t as any).fechaAsignacionPA;
        return tieneEscaladoA && tieneHoraEscalamiento;
      });

      let tiempoEscalamientoHoras = 0;
      if (escalados.length > 0) {
        const totalHoras = escalados.reduce((sum, t) => {
          const horaInicio = new Date(t.createdAt).getTime();
          const horaEscalamiento = new Date((t as any).horaEscalamiento || (t as any).escaladoEnviadoA || (t as any).fechaAsignacionPA).getTime();
          return sum + Math.max(0, (horaEscalamiento - horaInicio) / 36e5);
        }, 0);
        tiempoEscalamientoHoras = Math.round((totalHoras / escalados.length) * 100) / 100;
      }

      console.log('📊 [GrupoD] Tickets escalados:', escalados.length, '| Promedio:', tiempoEscalamientoHoras + 'h');

      const fallasCriticas = incidentesMayores;
      const fallasDocumentadas = fallasCriticas.filter(t => {
        const tieneActualizacion = t.updatedAt && t.createdAt && new Date(t.updatedAt).getTime() !== new Date(t.createdAt).getTime();
        const tieneBitacora = ((t as any).bitacora || '').trim().length > 0;
        const tieneTT = ((t as any).ticketCambio || (t as any).ttCambio || '').toString().trim().length > 0;
        const estaDocumentado = (t as any).documentado === true || (t as any).cambioDocumentado === true;
        return tieneActualizacion || tieneBitacora || tieneTT || estaDocumentado;
      });

      const pctCambiosDocumentados = fallasCriticas.length > 0
        ? Math.round((fallasDocumentadas.length / fallasCriticas.length) * 10000) / 100
        : 0;

      console.log('📊 [GrupoD] Fallas críticas:', fallasCriticas.length);
      console.log(' [GrupoD] Fallas documentadas:', fallasDocumentadas.length);
      console.log(' [GrupoD] % Documentados calculado:', pctCambiosDocumentados + '%');

      const rankingServiciosConNombres = this.groupCount(tickets, t => {
        const tipoClienteId = String(t.tipoCliente);
        const nombreServicio = tipoClienteMap.get(tipoClienteId);

        if (!nombreServicio || !tipoClienteId || tipoClienteId.length < 3) {
          return 'FALLAS MASIVAS';
        }

        return nombreServicio;
      });

      const casoMasDemandante = rankingServiciosConNombres.length > 0 ? rankingServiciosConNombres[0] : null;

      const horasEnteras = Math.floor(tiempoEscalamientoHoras);
      const minutosRestantes = Math.round((tiempoEscalamientoHoras - horasEnteras) * 60);
      const tiempoFormateado = `${horasEnteras}h ${minutosRestantes}m`;

      return {
        cards: [
          { title: 'Incidentes mayores', value: `${incidentesMayores.length}`, color: '#c62828', subtitle: 'Masivos/Plataforma' },
          { title: 'Tiempo escalamiento', value: tiempoFormateado, color: '#f57c00', subtitle: 'Promedio horas' },
          { title: '% cambios documentados', value: `${pctCambiosDocumentados}%`, color: '#388e3c', subtitle: 'Post-falla crítica' },
          { title: 'Caso más demandante', value: casoMasDemandante ? `${casoMasDemandante.cantidad} tickets` : '0 tickets', color: '#1976d2', subtitle: casoMasDemandante?.name || 'Sin datos' },
        ],
        incidentesMayoresPorMes: incidentesPorMes,
        tiempoEscalamientoHoras,
        rankingServicios: rankingServiciosConNombres,
        casoMasDemandante,
        totalFallasCriticas: fallasCriticas.length,
        totalFallasDocumentadas: fallasDocumentadas.length,
      };
    } catch (error) {
      console.error('❌ [GrupoD] ERROR CRÍTICO:', error);
      throw error;
    }
  }

  private countByTipoIncidencia(tickets: any[]) {
    const counts = { PUNTUAL: 0, MASIVA: 0, MANTENIMIENTO: 0, SIN_CLASIFICAR: 0 };

    const normalize = (t: any): string => {
      const raw = t.incidentType || t.tipoIncidencia || '';
      const value = Array.isArray(raw) ? raw[0] : raw;
      return (value || '').toString().toUpperCase().trim();
    };

    // Log para diagnóstico
    if (tickets.length > 0) {
      const tiposUnicos = [...new Set(tickets.map(t => normalize(t)))];
      console.log('🔍 [countByTipoIncidencia] Tipos únicos encontrados:', tiposUnicos);
      console.log('🔍 [countByTipoIncidencia] Total tickets a procesar:', tickets.length);
    }

    tickets.forEach(t => {
      const tipo = normalize(t);

      // ✅ Matching más preciso: buscar palabras clave específicas
      if (tipo.includes('MASIVA')) {
        counts.MASIVA++;
      } else if (tipo.includes('MANTENIMIENTO') || tipo.includes('VENTANA')) {
        counts.MANTENIMIENTO++;
      } else if (tipo.includes('PUNTUAL')) {
        counts.PUNTUAL++;
      } else if (tipo.includes('FALLA')) {
        // Si dice "FALLA" pero no es MASIVA ni PUNTUAL, asumir PUNTUAL
        counts.PUNTUAL++;
      } else {
        counts.SIN_CLASIFICAR++;
        console.log('⚠️ [countByTipoIncidencia] Ticket sin clasificar:', {
          caseNumber: t.caseNumber,
          incidentType: t.incidentType,
          tipoIncidencia: t.tipoIncidencia
        });
      }
    });

    console.log('📊 [countByTipoIncidencia] Conteo final:', counts);
    return counts;
  }

  private esTurnoDiurno(d: Date): boolean {
    const h = d.getHours();
    return h >= 7 && h < 19;
  }

  private groupCount(tickets: any[], keyFn: (t: any) => string) {
    const map = new Map<string, number>();
    tickets.forEach(t => {
      const k = keyFn(t);
      map.set(k, (map.get(k) || 0) + 1);
    });
    return Array.from(map.entries())
      .map(([name, cantidad]) => ({ name, cantidad }))
      .sort((a, b) => b.cantidad - a.cantidad);
  }

  private groupByMonth(tickets: any[]) {
    const map = new Map<string, number>();
    tickets.forEach(t => {
      const d = new Date(t.createdAt);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      map.set(key, (map.get(key) || 0) + 1);
    });
    return Array.from(map.entries())
      .map(([mes, cantidad]) => ({ mes, cantidad }))
      .sort((a, b) => a.mes.localeCompare(b.mes));
  }

  private calcularFallasRecurrentes(tickets: any[]) {
    const combos = new Map<string, { servicio: string; causaRaiz: string; cantidad: number }>();
    tickets.forEach(t => {
      const servicio = t.tipoCliente || 'SIN_SERVICIO';
      const causaRaiz = (t as any).causaRaiz || 'SIN_CAUSA';
      const key = `${servicio}||${causaRaiz}`;
      if (!combos.has(key)) combos.set(key, { servicio, causaRaiz, cantidad: 0 });
      combos.get(key)!.cantidad += 1;
    });
    return Array.from(combos.values()).filter(r => r.cantidad > 1).sort((a, b) => b.cantidad - a.cantidad);
  }

  private obtenerTiempoPromedioPorServicio(
    tickets: Array<Ticket>,
  ): { title: string; value: number }[] {
    const acc = new Map<string, { sum: number; n: number }>();
    tickets.forEach((ticket) => {
      const key = ticket.tipoCliente || 'SIN_CLASIFICAR';
      const cur = acc.get(key) || { sum: 0, n: 0 };
      cur.sum += ticket.mttrTotal || 0;
      cur.n += 1;
      acc.set(key, cur);
    });
    const promedioPorServicio = Array.from(acc.entries())
      .map(([title, { sum, n }]) => ({
        title,
        value: n ? Math.round((sum / n) * 100) / 100 : 0,
      }))
      .sort((a, b) => b.value - a.value);

    return promedioPorServicio;
  }

  private async aggregateAverageMttrByField(
    field: 'networkCategory' | 'tipoCliente',
    ids: string[],
    matchQuery: any = {},
  ): Promise<Map<string, number>> {
    if (ids.length === 0) return new Map();
    const results = await this.ticketRepository
      .aggregate<{ _id: string; averageMttr: number }>([
        { $match: { ...matchQuery, [field]: { $in: ids }, mttrTotal: { $exists: true, $ne: null } } },
        { $group: { _id: `$${field}`, averageMttr: { $avg: '$mttrTotal' } } },
      ])
      .toArray();
    return new Map(results.map(({ _id, averageMttr }) => [_id, Math.round(averageMttr * 100) / 100]));
  }

  private mapMttrByMiscellaneous(items: Miscellaneous[], mttrById: Map<string, number>): { title: string; value: number }[] {
    return items.map((item) => ({ title: item.valor, value: mttrById.get(item._id.toString()) ?? 0 }));
  }
}