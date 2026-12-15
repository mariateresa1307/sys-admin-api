import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  ForbiddenException,
  Inject,
  forwardRef,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { MongoRepository } from 'typeorm';
import { Ticket } from './entities/ticket.entity';
import { ObjectId } from 'mongodb';
import { TicketDto } from './dto/create-ticket.dto';
import { UpdateTicketDto } from './dto/update-ticket.dto';
import { TICKET_STATUS } from 'src/utils/constants/tickets';
import { UsersService } from 'src/users/users.service';
import { User } from 'src/users/entities/user.entity';
import { Request } from 'express';
import { AuditLog } from '../auth/entities/audit-log.entity';
import { Miscellaneous } from '../miscellaneous/entities/miscellaneous.entity';
import { Service } from '../service/entities/service.entity';
import { getClientIp } from '../utils/constants/get-client-ip';
import { UserSessionsService } from '../userSessions/userSessions.service';
import { NotificationsService } from '../notifications/notifications.service';
@Injectable()
export class TicketService {
  private readonly logger = new Logger(TicketService.name);

  constructor(
    @InjectRepository(Ticket)
    private readonly ticketRepository: MongoRepository<Ticket>,
    private readonly usersService: UsersService,
    private readonly userSessionsService: UserSessionsService,
    @Inject(forwardRef(() => NotificationsService))
    private readonly notificationsService: NotificationsService,
    @InjectRepository(AuditLog)
    private readonly auditLogRepository: MongoRepository<AuditLog>,
    @InjectRepository(Miscellaneous)
    private readonly miscellaneousRepository: MongoRepository<Miscellaneous>,
    @InjectRepository(Service)
    private readonly serviceRepository: MongoRepository<Service>,
  ) { }

  async createTicket(createTicketDto: TicketDto, userId?: string): Promise<Ticket> {
    // 1. Validación de formato de seguridad (por si el DTO es omitido)
    if (!/^[A-Z]{4}-\d{6}$/.test(createTicketDto.caseNumber)) {
      throw new BadRequestException('El número de caso debe tener el formato: 4 letras mayúsculas, guion y 6 números (ej. DIST-506009)');
    }



    let attempts = 0;
    const maxAttempts = 5;
    let currentCaseNumber = createTicketDto.caseNumber;

    // 2. Bucle para garantizar que no haya repetición en la BD
    while (attempts < maxAttempts) {
      const existingTicket = await this.ticketRepository.findOne({
        caseNumber: currentCaseNumber
      } as any);

      if (!existingTicket) {
        // ✅ No existe, es seguro crearlo

        const tipoClienteNormalizado = this.normalizeTipoCliente(createTicketDto.tipoCliente, createTicketDto.incidentType);



        const newTicket = this.ticketRepository.create({
          ...createTicketDto,
          // ✅ Guardar como string o array nativo de MongoDB. NO usar .join(', ')
          tipoCliente: tipoClienteNormalizado as any,
          caseNumber: currentCaseNumber,
          operatorResponsable: userId || undefined,
          tiempoAsignadoOperador: 0,
          fechaAsignacionOpA: new Date(),
          historialAsignaciones: [],

        });
        const savedTicket = await this.ticketRepository.save(newTicket);
        return Array.isArray(savedTicket) ? savedTicket[0]! : savedTicket;
      }

      // ⚠️ Ya existe, generamos uno nuevo con el mismo prefijo
      attempts++;
      const prefix = currentCaseNumber.split('-')[0] || 'TCKT';
      const randomNum = Math.floor(100000 + Math.random() * 900000).toString();
      currentCaseNumber = `${prefix}-${randomNum}`;
    }

    throw new BadRequestException('No se pudo generar un número de ticket único después de varios intentos. Intente nuevamente.');
  }


  private normalizeStatus(status: any): string {
    if (!status) return '';
    return String(status).trim().toUpperCase().replace(/[\s-]+/g, '_');
  }

  private getStatusOrder(status: any): number {
    const normalized = this.normalizeStatus(status);
    switch (normalized) {
      case 'EN_GESTION':
      case 'EN_GESTION': return 1;
      case 'EN_HOLD':
      case 'HOLD':       return 2;   // ✅ tolera 'HOLD' sin prefijo
      case 'ACTIVO':     return 3;
      case 'CERRADO':    return 4;
      default:           return 999;
    }
  }

  // Dentro de TicketService
  private normalizeTipoCliente(tipoCliente: string | string[] | undefined, incidentType?: string): string | string[] | undefined {
    if (tipoCliente === undefined || tipoCliente === null) return undefined;

    const upperIncident = (incidentType || '').toUpperCase();
    const esMultiseleccion = upperIncident.includes('MASIVA') ||
      upperIncident.includes('VENTANA') ||
      upperIncident.includes('MANTENIMIENTO');

    if (esMultiseleccion) {
      return Array.isArray(tipoCliente) ? tipoCliente : [tipoCliente];
    } else {
      return Array.isArray(tipoCliente) ? (tipoCliente[0] || undefined) : tipoCliente;
    }
  }


    async findAllPaginated(
    page = 1,
    limit = 10,
    filters: {
      caseNumber?: string;
      subject?: string;
      status?: string;
      excludeStatus?: string;
      primerNombre?: string;
      operatorId?: string;
      tipoCliente?: string;
      incidentType?: string;
      fechaInicioFalla?: string;
      ttZoho?: string;
    } = {},
  ) {
    console.log('🔍 [findAllPaginated] Filtros recibidos:', filters);

    const take = limit > 0 ? limit : 10;
    const skip = page > 1 ? (page - 1) * take : 0;
    const where = await this.buildSearchFilter(filters);

    const findOptions: Record<string, unknown> = {
      order: { createdAt: 'DESC' },
    };
    if (where) findOptions.where = where;

    // ✅ 1. Traer TODOS los que coinciden (sin paginar en BD)
    const allTickets = await this.ticketRepository.find(findOptions as any);
    console.log(`📦 [findAllPaginated] Tickets que coinciden: ${allTickets.length}`);

    // ✅ 2. Ordenar por STATUS antes de paginar (status → fecha DESC)
    const sortedAll = allTickets.sort((a: any, b: any) => {
      const orderA = this.getStatusOrder(a.status);
      const orderB = this.getStatusOrder(b.status);
      if (orderA !== orderB) return orderA - orderB;
      return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
    });

    const total = sortedAll.length;

    // ✅ 3. Paginar en memoria (después del orden por status)
    const pageData = sortedAll.slice(skip, skip + take);

    // ✅ 4. Poblar SOLO la página actual (tipoCliente + serviciosAfectados)
    const populated = await Promise.all(
      pageData.map(async (ticket) => {
        if (ticket.tipoCliente) {
          try {
            const rawIds = Array.isArray(ticket.tipoCliente) ? ticket.tipoCliente : [ticket.tipoCliente];

            const validObjectIds = rawIds
              .map((id: any) => {
                if (typeof id === 'string') return id;
                if (id && typeof id === 'object') {
                  const str = id.toString();
                  const match = str.match(/ObjectId\(['"]?([0-9a-fA-F]{24})['"]?\)/);
                  return match ? match[1] : str;
                }
                return null;
              })
              .filter((id: any): id is string => id && /^[0-9a-fA-F]{24}$/.test(id))
              .map((id: string) => new ObjectId(id));

            if (validObjectIds.length > 0) {
              const docs = await this.miscellaneousRepository.find({
                _id: { $in: validObjectIds }
              } as any);

              if (docs.length > 0) {
                (ticket as any).tipoCliente = Array.isArray(ticket.tipoCliente) ? docs : docs[0];
              }
            }
          } catch (error) {
            console.warn('⚠️ Error populando tipoCliente:', error);
          }
        }

        if (Array.isArray(ticket.serviciosAfectados) && ticket.serviciosAfectados.length > 0) {
          try {
            const idsValidos = ticket.serviciosAfectados
              .filter((id: any) => typeof id === 'string' && id.length === 24);

            if (idsValidos.length > 0) {
              const serviciosEncontrados = await this.serviceRepository.find({
                where: {
                  _id: { $in: idsValidos.map((id: string) => new ObjectId(id)) }
                } as any
              });

              if (serviciosEncontrados.length > 0) {
                ticket.serviciosAfectados = serviciosEncontrados as any;
              }
            }
          } catch (error) {
            console.warn('⚠️ Error populando serviciosAfectados:', error);
          }
        }

        return ticket;
      })
    );

    // ✅ 5. Enriquecer con usuarios (solo la página actual)
    const enrichedData = await this.enrichTicketsWithUsers(populated);

    return {
      data: enrichedData,
      total,
      page,
      limit: take,
      totalPages: Math.ceil(total / take),
    };
  }

  private async enrichTicketsWithUsers(tickets: Ticket[]) {
    const userIds = new Set<string>();

    for (const ticket of tickets) {
      if (ticket.operatorAsignado) userIds.add(ticket.operatorAsignado);
      if (ticket.operatorResponsable) userIds.add(ticket.operatorResponsable);
    }

    const userMap = new Map<string, Omit<User, 'clave'>>();

    await Promise.all(
      [...userIds].map(async (id) => {
        try {
          const user = await this.usersService.findUserById(id);
          const { clave, ...userWithoutPassword } = user;
          void clave;
          userMap.set(id, userWithoutPassword);
        } catch {
          // Ignorar errores de usuario no encontrado
        }
      }),
    );

    return tickets.map((ticket) => ({
      ...ticket,
      operatorAsignado: ticket.operatorAsignado
        ? userMap.get(ticket.operatorAsignado) ?? ticket.operatorAsignado
        : ticket.operatorAsignado,
      operatorResponsable: ticket.operatorResponsable
        ? userMap.get(ticket.operatorResponsable) ?? ticket.operatorResponsable
        : ticket.operatorResponsable,
    }));
  }

  private async buildSearchFilter(filters: {
    caseNumber?: string;
    subject?: string;
    status?: string;
    excludeStatus?: string;
    primerNombre?: string;
    operatorId?: string;
    tipoCliente?: string;
    incidentType?: string;
    fechaInicioFalla?: string;
    ttZoho?: string;
  }) {
    const andConditions: any[] = [];

    if (filters.caseNumber?.trim()) {
      andConditions.push({ caseNumber: { $regex: filters.caseNumber.trim(), $options: 'i' } });
    }

    if (filters.subject?.trim()) {
      andConditions.push({ subject: { $regex: filters.subject.trim(), $options: 'i' } });
    }

    if (filters.status?.trim()) {
      const escapeRegex = (str: string) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

      // Normaliza: 'en_hold' → ^en[\s_-]hold$ (coincide con 'EN_HOLD', 'EN HOLD', 'en-hold')
      const buildPattern = (s: string) => {
        const normalized = s.trim().toLowerCase().replace(/[\s_-]+/g, '_');
        return '^' + normalized.split('_').map(escapeRegex).join('[\\s_-]') + '$';
      };

      const statusArray = filters.status.split(',').map(s => s.trim()).filter(Boolean);

      if (statusArray.length > 1) {
        andConditions.push({
          status: { $in: statusArray.map(s => new RegExp(buildPattern(s), 'i')) },
        });
      } else if (statusArray.length === 1) {
        andConditions.push({
          status: new RegExp(buildPattern(statusArray[0]), 'i'),
        });
      }
    } else if (filters.excludeStatus?.trim()) {
      andConditions.push({ status: { $not: new RegExp(`^${filters.excludeStatus.trim()}$`, 'i') } });
    }


    if (filters.operatorId?.trim() || filters.primerNombre?.trim()) {
      const orConditions: any[] = [];
      if (filters.operatorId?.trim()) {
        const id = filters.operatorId.trim();
        const idVariants = /^[0-9a-fA-F]{24}$/.test(id) ? [id, new ObjectId(id)] : [id];
        orConditions.push({ operatorAsignado: { $in: idVariants } });
        orConditions.push({ operatorResponsable: { $in: idVariants } });
      }
      if (filters.primerNombre?.trim()) {
        const term = filters.primerNombre.trim();
        orConditions.push({ operatorResponsable: { $regex: term, $options: 'i' } });
        orConditions.push({ operatorAsignado: { $regex: term, $options: 'i' } });
        orConditions.push({ operador: { $regex: term, $options: 'i' } });
      }
      if (orConditions.length > 0) andConditions.push({ $or: orConditions });
    }

    // ✅ SOLUCIÓN DEFINITIVA: Buscar por string O por ObjectId usando $or
    if (filters.tipoCliente?.trim()) {
      const searchValue = filters.tipoCliente.trim();
      if (/^[0-9a-fA-F]{24}$/.test(searchValue)) {
        andConditions.push({ tipoCliente: { $in: [searchValue, new ObjectId(searchValue)] } });
      } else {
        try {
          const docs = await this.miscellaneousRepository.find({
            categoria: 'TIPO_CLIENTE',
            valor: { $regex: `^${searchValue}$`, $options: 'i' }
          } as any);
          const oids = docs.map((d: any) => d._id);
          if (oids.length > 0) {
            andConditions.push({ tipoCliente: { $in: [...oids, searchValue] } });
          } else {
            andConditions.push({ tipoCliente: searchValue });
          }
        } catch {
          andConditions.push({ tipoCliente: searchValue });
        }
      }
    }


    if (filters.incidentType?.trim()) {
      andConditions.push({ incidentType: { $regex: filters.incidentType.trim(), $options: 'i' } });
    }
    if (filters.ttZoho?.trim()) {
      const raw = filters.ttZoho.trim();
      const normalized = raw.startsWith('#') ? raw : `#${raw}`;
      const escaped = normalized.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      andConditions.push({ ttZoho: { $regex: escaped, $options: 'i' } });
    }
    if (filters.fechaInicioFalla?.trim()) {
      const fechaStr = filters.fechaInicioFalla.trim();
      const partes = fechaStr.split(/[-/]/);
      if (partes.length === 3) {
        let y: number, m: number, d: number;
        if (partes[0].length === 4) [y, m, d] = partes.map(Number);   // YYYY-MM-DD
        else[d, m, y] = partes.map(Number);                            // DD-MM-YYYY

        const isoDay = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
        // Rango en UTC equivalente a 00:00–23:59 de Venezuela (UTC-4)
        const dayStart = new Date(Date.UTC(y, m - 1, d, 4, 0, 0, 0));
        const dayEnd = new Date(Date.UTC(y, m - 1, d, 27, 59, 59, 999));
        const range = { $gte: dayStart, $lte: dayEnd };

        andConditions.push({
          $or: [
            // 1) horaInicioFalla guardado como string naive "YYYY-MM-DDTHH:mm"
            { horaInicioFalla: { $regex: `^${isoDay}` } },
            // 2) horaInicioFalla guardado como Date (UTC)
            { horaInicioFalla: range },
            // 3) fallback a createdAt (Date) para el mismo día Venezuela
            { horaInicioFalla: null, createdAt: range },
            { horaInicioFalla: undefined, createdAt: range },
          ],
        });
      }
    }

    if (andConditions.length === 0) return null;
    return andConditions.length === 1 ? andConditions[0] : { $and: andConditions };
  }



  async findTicketById(id: string): Promise<Ticket> {
    let objectId: ObjectId;
    try {
      objectId = new ObjectId(id);
    } catch {
      throw new BadRequestException('ID inválido');
    }

    const ticket = await this.ticketRepository.findOneBy({ _id: objectId } as any);
    if (!ticket) {
      throw new NotFoundException(`Ticket con ID ${id} no encontrado`);
    }


    if (ticket.tipoCliente) {
      try {
        const rawIds = Array.isArray(ticket.tipoCliente) ? ticket.tipoCliente : [ticket.tipoCliente];

        const validObjectIds = rawIds
          .map((id: any) => {
            if (typeof id === 'string') return id;
            if (id && typeof id === 'object') {
              const str = id.toString();
              const match = str.match(/ObjectId\(['"]?([0-9a-fA-F]{24})['"]?\)/);
              return match ? match[1] : str;
            }
            return null;
          })
          .filter((id: any): id is string => id && /^[0-9a-fA-F]{24}$/.test(id))
          .map((id: string) => new ObjectId(id));

        if (validObjectIds.length > 0) {
          const docs = await this.miscellaneousRepository.find({
            _id: { $in: validObjectIds }
          } as any);

          if (docs.length > 0) {
            (ticket as any).tipoCliente = Array.isArray(ticket.tipoCliente) ? docs : docs[0];
          }
        }
      } catch (error) {
        console.warn('⚠️ Error populando tipoCliente en findTicketById:', error);
      }
    }

    if (Array.isArray(ticket.serviciosAfectados) && ticket.serviciosAfectados.length > 0) {
      try {
        // Extraer IDs tanto si son strings como si son objetos con _id
        const idsValidos = ticket.serviciosAfectados
          .map((item: any) => {
            if (typeof item === 'string' && item.length === 24) return item;
            if (typeof item === 'object' && item !== null && item._id) return String(item._id);
            return null;
          })
          .filter((idStr: string | null): idStr is string => idStr !== null);

        if (idsValidos.length > 0) {
          const serviciosEncontrados = await this.serviceRepository.find({
            where: {
              _id: { $in: idsValidos.map((idStr: string) => new ObjectId(idStr)) }
            } as any
          });

          if (serviciosEncontrados.length > 0) {
            ticket.serviciosAfectados = serviciosEncontrados as any;
          }
        }
      } catch (error) {
        console.warn('⚠️ Error populando serviciosAfectados:', error);
      }
    }

    return {
      ...ticket,
      createdAt: ticket.createdAt || ticket._id.getTimestamp(),
      updatedAt: ticket.updatedAt || ticket.createdAt,
    };
  }

  async updateTicket(id: string, updateTicketDto: UpdateTicketDto, req?: Request): Promise<Ticket> {
    let objectId: ObjectId;
    try { objectId = new ObjectId(id); } catch { throw new BadRequestException('ID inválido'); }

    const oldTicket = await this.ticketRepository.findOne({ _id: objectId } as any);
    if (!oldTicket) throw new NotFoundException(`Ticket con ID ${id} no encontrado`);

    const updateData = Object.fromEntries(
      Object.entries(updateTicketDto).filter(([, value]) => value !== undefined)
    );

    const oldAsignado = String(oldTicket.operatorAsignado || '').trim();
    const newAsignado = String(updateData.operatorAsignado || '').trim();
    const asignacionCambio = newAsignado && newAsignado !== oldAsignado;

    if (asignacionCambio && oldAsignado) {
      const ahora = new Date();
      const fechaAsignacionAnterior = oldTicket.fechaAsignacionOpA || oldTicket.createdAt;

      // Calcular tiempo transcurrido en minutos
      const tiempoTranscurrido = Math.max(
        0,
        Math.round((ahora.getTime() - new Date(fechaAsignacionAnterior).getTime()) / 60000)
      );

      // Acumular tiempo asignado
      const tiempoAcumulado = (oldTicket.tiempoAsignadoOperador || 0) + tiempoTranscurrido;

      // Registrar en historial
      const historial = oldTicket.historialAsignaciones || [];
      historial.push({
        operadorId: oldAsignado,
        operadorNombre: oldAsignado,
        desde: new Date(fechaAsignacionAnterior),
        hasta: ahora,
        duracionMinutos: tiempoTranscurrido,
      });

      updateData.tiempoAsignadoOperador = tiempoAcumulado;
      updateData.fechaAsignacionOpA = ahora;
      updateData.historialAsignaciones = historial;

      this.logger.log(
        `⏱️ [updateTicket] Operador ${oldAsignado} tuvo el ticket ${oldTicket.caseNumber} por ${tiempoTranscurrido}min. Total acumulado: ${tiempoAcumulado}min`
      );
    }
    //  Normalizar tipoCliente a array
    if (updateData.tipoCliente !== undefined) {
      const incidentType = updateData.incidentType || oldTicket.incidentType;
      updateData.tipoCliente = this.normalizeTipoCliente(updateData.tipoCliente as any, incidentType);
    }

    updateData.updatedAt = new Date();

    const result = await this.ticketRepository.updateOne({ _id: objectId }, { $set: updateData });
    if (result.matchedCount === 0) throw new NotFoundException(`Ticket con ID ${id} no encontrado`);


    // Si cambió la asignación, enviar NOTIFICACIÓN GENERAL a todos los operadores activos
    if (asignacionCambio) {
      try {
        const updatedTicket = await this.findTicketById(id);

        const userIdQuienAsigna =
          (req as any)?.user?._id?.toString() ||
          (req as any)?.user?.id?.toString() ||
          'SISTEMA';

        //  NOTIFICACIÓN GENERAL para todos los operadores activos
        await this.notificationsService.notifyActiveUsers({
          title: '🔄 Cambio de asignación',
          message: `El ticket ${updatedTicket.caseNumber} ha sido reasignado.`,
          type: 'ticket_assignment',
          ticketId: updatedTicket._id?.toString() || String(updatedTicket._id),
          ticketNumber: updatedTicket.caseNumber,
        });

        this.logger.log(
          `🔔 Notificación general de reasignación enviada para ticket ${oldTicket.caseNumber}`
        );
      } catch (error) {
        this.logger.error(`❌ Error enviando notificación de asignación:`, error);
        // No lanzamos el error para no romper el flujo de actualización
      }
    }

    return this.findTicketById(id);
  }


  async closeTicket(id: string, updateDto?: any, req?: Request): Promise<Ticket> {
    let objectId: ObjectId;
    try {
      objectId = new ObjectId(id);
    } catch {
      throw new BadRequestException('ID inválido');
    }

    const ticket = await this.ticketRepository.findOne({ _id: objectId } as any);
    if (!ticket) {
      throw new NotFoundException(`Ticket con ID ${id} no encontrado`);
    }

    const horaCierre = new Date();

    const formatDate = (dateVal: any) => {
      if (!dateVal) return 'N/A';
      try {
        return new Date(dateVal).toLocaleString('es-VE', {
          timeZone: 'America/Caracas',
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
          hour12: true
        });
      } catch {
        return 'N/A';
      }
    };

    const currentDescription = ticket.description || ticket.bitacora || '';

    const lineaCierre = `Fecha y hora de cierre ticket: ${formatDate(horaCierre)}`;

    let finalDescription = currentDescription;
    if (!currentDescription.includes('Fecha y hora de cierre ticket:')) {
      finalDescription = currentDescription
        ? `${currentDescription}\n${lineaCierre}`
        : lineaCierre;
    } else {
      finalDescription = currentDescription.replace(
        /Fecha y hora de cierre ticket:.*/,
        lineaCierre
      );
    }

    const userId = (req as any)?.user?._id?.toString() || (req as any)?.user?.id?.toString() || 'SYSTEM';

    const updateData: any = {
      status: TICKET_STATUS.CERRADO,
      horaCierreFalla: horaCierre,
      horaCierre: horaCierre,
      description: finalDescription,
      descripcion: finalDescription,
      updatedAt: new Date(),
      cerradoPor: userId,
    };

    if (ticket.operatorAsignado && ticket.fechaAsignacionOpA) {
      const tiempoFinal = Math.max(
        0,
        Math.round((horaCierre.getTime() - new Date(ticket.fechaAsignacionOpA).getTime()) / 60000)
      );
      const tiempoTotalAsignado = (ticket.tiempoAsignadoOperador || 0) + tiempoFinal;

      updateData.tiempoAsignadoOperador = tiempoTotalAsignado;

      // Agregar al historial
      const historial = ticket.historialAsignaciones || [];
      historial.push({
        operadorId: String(ticket.operatorAsignado),
        operadorNombre: String(ticket.operatorAsignado),
        desde: ticket.fechaAsignacionOpA,
        hasta: horaCierre,
        duracionMinutos: tiempoFinal,
      });
      updateData.historialAsignaciones = historial;

      this.logger.log(
        `⏱️ [closeTicket] Último operador ${ticket.operatorAsignado} tuvo el ticket ${ticket.caseNumber} por ${tiempoFinal}min. Total: ${tiempoTotalAsignado}min`
      );
    }

    if (updateDto) {
      if (updateDto.escaladoPor) updateData.escaladoPor = updateDto.escaladoPor;
      if (updateDto.imputable) updateData.imputable = updateDto.imputable;
    }

    await this.ticketRepository.updateOne(
      { _id: objectId },
      { $set: updateData },
    );

    if (req) {
      const userData = (req as any).user;
      await this.notificationsService.notifyTicketClosure(ticket, userData?._id?.toString() || 'SYSTEM');
    }

    return this.findTicketById(id);
  }


  // ✅ CORREGIDO: También actualiza updatedAt al reabrir
  async reopenTicket(id: string, req?: Request): Promise<Ticket> {
    let objectId: ObjectId;
    try {
      objectId = new ObjectId(id);
    } catch {
      throw new BadRequestException('ID inválido');
    }

    const ticket = await this.ticketRepository.findOne({ _id: objectId } as any);
    if (!ticket) {
      throw new NotFoundException(`Ticket con ID ${id} no encontrado`);
    }

    const userData = (req as any).user;

    if (!userData || (userData.isAdmin !== true && userData.role !== 'admin')) {
      throw new ForbiddenException('Solo los administradores pueden reabrir tickets');
    }

    const updateData = { status: TICKET_STATUS.ACTIVO, updatedAt: new Date() };
    await this.ticketRepository.updateOne({ _id: objectId }, { $set: updateData });


    return this.findTicketById(id);
  }


  async stats() {
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);

    const endOfToday = new Date();
    endOfToday.setHours(23, 59, 59, 999);

    const totalIncidencias = await this.ticketRepository.count({
      createdAt: {
        $gte: startOfToday,
        $lte: endOfToday,
      },
    } as any);

    const enGestion = await this.ticketRepository.count({
      status: TICKET_STATUS.EN_GESTION,
    } as any);

    const casosActivos = await this.ticketRepository.count({
      status: TICKET_STATUS.ACTIVO,
    } as any);

    const casosCerrados = await this.ticketRepository.count({
      status: TICKET_STATUS.CERRADO,
    } as any);

    return {
      totalIncidencias: enGestion + casosActivos + casosCerrados,
      enGestion,
      casosActivos,
      casosCerrados,
    };
  }

  async getReporteIncidencias(mes: string, tipoServicio?: string) {
    const [year, month] = mes.split('-').map(Number);
    const start = new Date(Date.UTC(year, month - 1, 1, 0, 0, 0, 0));
    const end = new Date(Date.UTC(year, month, 1, 0, 0, 0, 0));

    const pipeline: any[] = [
      { $match: { createdAt: { $gte: start, $lt: end } } },
      { $unwind: '$serviciosAfectados' },
      { $addFields: { servicioIdObj: { $convert: { input: '$serviciosAfectados', to: 'objectId', onError: null, onNull: null } } } },
      { $match: { servicioIdObj: { $ne: null } } },
      { $lookup: { from: 'services', localField: 'servicioIdObj', foreignField: '_id', as: 'servicioDoc' } },
      { $unwind: { path: '$servicioDoc', preserveNullAndEmptyArrays: false } },
    ];

    if (tipoServicio) pipeline.push({ $match: { 'servicioDoc.tipoServicio': tipoServicio } });

    pipeline.push(
      {
        $group: {
          _id: '$servicioDoc._id',
          tipoServicio: { $first: { $ifNull: ['$servicioDoc.tipoServicio', 'N/A'] } },
          servicioNombre: { $first: { $ifNull: ['$servicioDoc.name', { $ifNull: ['$servicioDoc.id_circuito', 'Servicio desconocido'] }] } },
          id_circuito: { $first: '$servicioDoc.id_circuito' },
          id_netuno: { $first: '$servicioDoc.id_netuno' },
          contrato: { $first: '$servicioDoc.contrato' },
          ultimaMilla: { $first: '$servicioDoc.ultimaMilla' },
          proveedorDelServicioCompartido: { $first: '$servicioDoc.proveedorDelServicioCompartido' },
          totalIncidencias: { $sum: 1 },
          abiertas: { $sum: { $cond: [{ $eq: [{ $toLower: { $ifNull: ['$status', ''] } }, 'cerrado'] }, 0, 1] } },
          cerradas: { $sum: { $cond: [{ $eq: [{ $toLower: { $ifNull: ['$status', ''] } }, 'cerrado'] }, 1, 0] } },
          ultimaIncidencia: { $max: '$createdAt' },
          tickets: {
            $push: {
              _id: { $toString: '$_id' }, caseNumber: { $ifNull: ['$caseNumber', 'S/N'] },
              subject: { $ifNull: ['$subject', 'Sin asunto'] }, status: { $ifNull: ['$status', 'N/A'] },
              createdAt: '$createdAt', incidentType: { $ifNull: ['$incidentType', 'Sin Clasificar'] },
            },
          },
        },
      },
      { $sort: { totalIncidencias: -1 } },
    );

    const servicios = await this.ticketRepository.aggregate(pipeline).toArray();
    const totales = servicios.reduce((acc: any, s: any) => ({
      total: acc.total + s.totalIncidencias, abiertas: acc.abiertas + s.abiertas,
      cerradas: acc.cerradas + s.cerradas, servicios: acc.servicios + 1,
    }), { total: 0, abiertas: 0, cerradas: 0, servicios: 0 });

    return { servicios, totales };
  }


  async findStaleTickets(beforeDate: Date) {
    return await this.ticketRepository.find({ where: { updatedAt: { $lte: beforeDate }, status: { $not: { $regex: /cerrado|closed|resuelto|cancelado/i } } } });
  }

  async findDelayedTickets(beforeDate: Date) {
    return await this.ticketRepository.find({ where: { updatedAt: { $lte: beforeDate }, operatorAsignado: { $exists: true }, status: { $not: { $regex: /cerrado|closed|resuelto|cancelado/i } } } });
  }



  async findUnassignedStaleTickets(beforeDate: Date) {
    return await this.ticketRepository.find({
      where: {
        updatedAt: { $lte: beforeDate },
        status: { $not: { $regex: /cerrado|closed|resuelto|cancelado/i } },
        $or: [{ operatorAsignado: { $exists: false } }, { operatorAsignado: null }, { operatorAsignado: '' }]
      }
    } as any);
  }


  async getLeastLoadedOperator(excludeUserId?: string) {
    // 1. Obtener IDs de usuarios activos (online en los últimos 10 min)
    const activeUserIds = await this.userSessionsService.getActiveUserIds();

    // 2. Excluir al operador responsable de la lista de candidatos
    const candidateUserIds = excludeUserId
      ? activeUserIds.filter(id => id !== String(excludeUserId))
      : activeUserIds;

    if (candidateUserIds.length === 0) {
      this.logger.warn('⚠️ No hay otros operadores online disponibles para asignación (excluyendo al responsable)');
      return null;
    }

    // 3. Contar tickets activos SOLO para los candidatos restantes
    const counts = await this.ticketRepository.aggregate([
      {
        $match: {
          status: { $not: { $regex: /cerrado|closed|resuelto|cancelado/i } },
          operatorAsignado: { $in: candidateUserIds }
        }
      },
      { $group: { _id: '$operatorAsignado', activeTickets: { $sum: 1 } } }
    ]).toArray();

    // 4. Obtener datos de los usuarios candidatos
    const allUsers = await this.usersService.findAll({ isActive: true });
    const onlineOperators = allUsers.filter(u =>
      candidateUserIds.includes(u._id.toString()) &&
      (u.role === 'operador' || u.role === 'admin' || u.role === 'editor')
    );

    if (onlineOperators.length === 0) {
      this.logger.warn('⚠️ No hay operadores online con roles válidos disponibles');
      return null;
    }

    // 5. Asignar la carga a cada operador online
    const operatorsWithLoad = onlineOperators.map(op => {
      const countData = counts.find(c => c._id === op._id.toString());
      return {
        user: op,
        load: countData ? countData.activeTickets : 0
      };
    });

    // 6. Ordenar por carga ascendente
    operatorsWithLoad.sort((a, b) => a.load - b.load);

    const selected = operatorsWithLoad[0].user;
    this.logger.log(`✅ Operador seleccionado: ${selected.email} con ${operatorsWithLoad[0].load} tickets activos`);

    return selected;
  }

  async holdTicket(id: string, reason: string, req?: Request): Promise<Ticket> {
    let objectId: ObjectId;
    try { objectId = new ObjectId(id); } catch { throw new BadRequestException('ID inválido'); }

    const ticket = await this.ticketRepository.findOne({ _id: objectId } as any);
    if (!ticket) throw new NotFoundException(`Ticket ${id} no encontrado`);

    // ✅ Normalizar antes de comparar
    const currentStatus = this.normalizeStatus(ticket.status);

    if (currentStatus === 'CERRADO') {
      throw new BadRequestException('No se puede pausar un ticket cerrado');
    }
    if (currentStatus === 'EN_HOLD') {
      throw new BadRequestException('El ticket ya está en hold');
    }
    if (currentStatus !== 'ACTIVO') {
      throw new BadRequestException('Solo se pueden pausar tickets activos');
    }

    const userId = (req as any)?.user?._id?.toString() || (req as any)?.user?.id?.toString() || 'SYSTEM';
    const ahora = new Date();

    // ✅ Pausar el contador de tiempo asignado
    const tiempoHastaHold = ticket.fechaAsignacionOpA
      ? Math.max(0, Math.round((ahora.getTime() - new Date(ticket.fechaAsignacionOpA).getTime()) / 60000))
      : 0;
    const tiempoAcumulado = (ticket.tiempoAsignadoOperador || 0) + tiempoHastaHold;

    const updateData: any = {
      status: TICKET_STATUS.HOLD,
      holdReason: reason,
      holdDate: ahora,
      holdBy: userId,
      holdCount: (ticket.holdCount || 0) + 1,
      tiempoAsignadoOperador: tiempoAcumulado,  // ✅ Guarda el tiempo hasta el hold
      updatedAt: ahora,
    };

    await this.ticketRepository.updateOne({ _id: objectId }, { $set: updateData });

    await this.notificationsService.notifyActiveUsers({
      title: '⏸️ Ticket en Hold',
      message: `El ticket ${ticket.caseNumber} ha sido pausado. Razón: ${reason}`,
      type: 'ticket_hold',
      ticketId: ticket._id.toString(),
      ticketNumber: ticket.caseNumber,
    });

    this.logger.log(`⏸️ [holdTicket] Ticket ${ticket.caseNumber} en hold por ${userId}`);
    return this.findTicketById(id);
  }

  async resumeTicket(id: string, req?: Request): Promise<Ticket> {
    let objectId: ObjectId;
    try { objectId = new ObjectId(id); } catch { throw new BadRequestException('ID inválido'); }

    const ticket = await this.ticketRepository.findOne({ _id: objectId } as any);
    if (!ticket) throw new NotFoundException(`Ticket ${id} no encontrado`);

    // ✅ Normalizar antes de comparar
    const currentStatus = this.normalizeStatus(ticket.status);

    if (currentStatus !== 'EN_HOLD') {
      throw new BadRequestException('El ticket no está en hold');
    }

    const ahora = new Date();
    const tiempoEnHold = ticket.holdDate
      ? Math.round((ahora.getTime() - new Date(ticket.holdDate).getTime()) / 60000)
      : 0;

    const userId = (req as any)?.user?._id?.toString() || (req as any)?.user?.id?.toString() || 'SYSTEM';

    const historial = ticket.historialHolds || [];
    historial.push({
      operadorId: ticket.holdBy || userId,
      operadorNombre: ticket.holdBy || userId,
      desde: ticket.holdDate || ahora,
      hasta: ahora,
      duracionMinutos: tiempoEnHold,
      razon: ticket.holdReason || 'Sin razón especificada',
    });

    const updateData: any = {
      status: TICKET_STATUS.ACTIVO,
      holdReason: undefined,
      holdDate: undefined,
      holdBy: undefined,
      tiempoEnHold: (ticket.tiempoEnHold || 0) + tiempoEnHold,
      historialHolds: historial,
      fechaAsignacionOpA: ahora,  // ✅ Reinicia el contador al reanudar
      updatedAt: ahora,
    };

    await this.ticketRepository.updateOne({ _id: objectId }, { $set: updateData });

    await this.notificationsService.notifyActiveUsers({
      title: '▶️ Ticket Reanudado',
      message: `El ticket ${ticket.caseNumber} ha sido reanudado después de ${tiempoEnHold} min en hold.`,
      type: 'ticket_resume',
      ticketId: ticket._id.toString(),
      ticketNumber: ticket.caseNumber,
    });

    this.logger.log(`▶️ [resumeTicket] Ticket ${ticket.caseNumber} reanudado por ${userId}`);
    return this.findTicketById(id);
  }

}