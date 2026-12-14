import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { MongoRepository, ObjectId } from 'typeorm';
import { Notification } from './entities/notification.entity';
import { UserSessionsService } from '../userSessions/userSessions.service';
import { TicketService } from '../ticket/ticket.service';
import { Cron } from '@nestjs/schedule';
import { UsersService } from '../users/users.service';

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(
    @InjectRepository(Notification)
    private readonly notificationRepository: MongoRepository<Notification>,
    private readonly userSessionsService: UserSessionsService,
    private readonly ticketsService: TicketService,
    private readonly usersService: UsersService,
  ) {}

  async createNotification(data: {
    userId: string;
    title: string;
    message: string;
    type: string;
    ticketId?: string;
    ticketNumber?: string;
     ticketNumbers?: string[];
  }): Promise<Notification> {
    const notification = this.notificationRepository.create({
      ...data,
      read: false,
    });
    const saved = await this.notificationRepository.save(notification);
    return saved;
  }

  async notifyActiveUsers(data: {
    title: string;
    message: string;
    type: string;
    ticketId?: string;
    ticketNumber?: string;
     ticketNumbers?: string[];
  }): Promise<number> {
    const activeUserIds = await this.userSessionsService.getActiveUserIds();
    let notificationsCreated = 0;
    
    for (const userId of activeUserIds) {
      await this.createNotification({ userId, ...data });
      notificationsCreated++;
    }

    this.logger.log(`🔔 Notificación enviada a ${notificationsCreated} usuarios activos`);
    return notificationsCreated;
  }

  async getUserNotifications(userId: string, limit: number = 50) {
    return await this.notificationRepository.find({
      where: { userId: String(userId) },
      order: { createdAt: 'DESC' },
      take: limit,
    });
  }
async markAsRead(notificationId: string) {
  try {
    // ✅ Convertir string a ObjectId para que MongoDB lo encuentre
    const objectId = new ObjectId(notificationId);
    const result = await this.notificationRepository.update(
      { _id: objectId } as any,
      { read: true } as any
    );
    this.logger.log(`🔔 [markAsRead] ID: ${notificationId} → affected: ${(result as any).affected}`);
    return result;
  } catch (error) {
    this.logger.error(`❌ [markAsRead] Error:`, error);
    return { affected: 0 };
  }
}

  // Actualiza todos los del usuario en lugar de borrar
  async markAllAsRead(userId: string) {
    return await this.notificationRepository.update(
      { userId: String(userId) } as any,
      { read: true } as any
    );
  }

  async countUnread(userId: string) {
    const unreadNotifications = await this.notificationRepository.find({
      where: { userId: String(userId), read: false },
    });
    return unreadNotifications.length;
  }

  async notifyTicketClosure(ticket: any, userId: string) {
    await this.createNotification({
      userId,
      title: ' Ticket cerrado exitosamente',
      message: `El ticket ${ticket.caseNumber} ha sido cerrado correctamente.`,
      type: 'ticket_closure',
      ticketId: ticket._id.toString(),
      ticketNumber: ticket.caseNumber,
    });
    this.logger.log(`🔔 Notificación de cierre enviada para ticket ${ticket.caseNumber}`);
  }

   async notifyManualAssignment(ticket: any, assignedUserId: string, assignedBy: string) {
    await this.createNotification({
      userId: assignedUserId,
      title: '🎫 Nuevo ticket asignado',
      message: `Se te ha asignado el ticket ${ticket.caseNumber}.`,
      type: 'ticket_assignment',
      ticketId: ticket._id.toString(),
      ticketNumber: ticket.caseNumber,
    });
    this.logger.log(`🔔 Notificación de asignación manual enviada para ticket ${ticket.caseNumber}`);
  }


// Crear notificación de resumen al iniciar sesión
 async notifyLoginSummary(userId: string) {
    try {
      const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
      const staleTickets = await this.ticketsService.findDelayedTickets(twoHoursAgo);

      if (staleTickets.length > 0) {
        const ticketNumbers = staleTickets.map(t => t.caseNumber);
        const preview = ticketNumbers.slice(0, 3).join(', ');
        const suffix = ticketNumbers.length > 3 ? `... y ${ticketNumbers.length - 3} más` : '';

        await this.createNotification({
          userId,
          title: `⚠️ ${staleTickets.length} ticket(s) requieren revisión`,
          message: `Al iniciar sesión, detectamos ${staleTickets.length} ticket(s) sin actualizar por más de 1 hora: ${preview}${suffix}`,
          type: 'login_stale_alert',
          ticketNumbers,
        });

        this.logger.log(`🔔 Notificación de ${staleTickets.length} tickets stale enviada`);
      }
    } catch (error) {
      this.logger.error('Error creando notificación de login:', error);
    }
  }

  // ==========================================
  // CRON JOBS
  // ==========================================

  @Cron('*/5 * * * *') 
  async cleanupOldReadNotifications() {
    this.logger.log('🧹 [CRON] Limpiando notificaciones leídas antiguas...');
    
    const fifteenMinutesAgo = new Date(Date.now() - 15 * 60 * 1000);
    
    try {
      const result = await this.notificationRepository.delete({
        read: true,
        createdAt: { $lt: fifteenMinutesAgo }
      } as any);
      
      const deletedCount = (result as any).deletedCount || (result as any).affected || 0;
      
      if (deletedCount > 0) {
        this.logger.log(`✅ [CRON] Se eliminaron ${deletedCount} notificaciones antiguas`);
      }
    } catch (error) {
      this.logger.error(' Error limpiando notificaciones antiguas:', error);
    }
  }

}