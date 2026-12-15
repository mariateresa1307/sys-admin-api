import {
  Entity,
  ObjectIdColumn,
  Column,
  CreateDateColumn,
  ObjectId,
} from 'typeorm';

export enum AuditAction {
  LOGIN = 'LOGIN',
  LOGIN_FAILED = 'LOGIN_FAILED',
  LOGOUT = 'LOGOUT',
  CREATE = 'CREATE',
  UPDATE = 'UPDATE',
  DELETE = 'DELETE',
  EXPORT = 'EXPORT',
  CAMBIO_CONTRASEÑA = 'CAMBIO_CONTRASEÑA',
  INTENTO_CAMBIO_CONTRASEÑA_FALLIDO = 'INTENTO_CAMBIO_CONTRASEÑA_FALLIDO',
  CIERRE_TICKET = 'CIERRE_TICKET',
  REAPERTURA_TICKET = 'REAPERTURA_TICKET',
  HOLD_TICKET = 'HOLD_TICKET',
  RESUME_TICKET = 'RESUME_TICKET',
}
export enum AuditModule {
  AUTH = 'AUTH',
  USER = 'USER',
  TICKET = 'TICKET',
  MISCELLANEOUS = 'MISCELLANEOUS',
  SERVICE = 'SERVICE',
}

@Entity('audit_logs')
export class AuditLog {
  @ObjectIdColumn()
  _id?: ObjectId;

  @Column({ type: 'objectId' as any, nullable: true })
  userId?: ObjectId;

  @Column({ nullable: true })
  userEmail?: string;

  @Column({ nullable: false })
  action?: string;

  @Column({ nullable: true })
  moduleId?: string;
  
  @Column({ nullable: true })
  recordId?: string;

  @Column({ type: 'text', nullable: true })
  oldValue?: string;

  @Column({ type: 'text', nullable: true })
  newValue?: string;

  @Column({ nullable: true })
  ipAddress?: string;

  @Column({ nullable: true })
  macAddress?: string;

  @Column({ nullable: true })
  sourceApplication?: string;

  @Column({ nullable: true, type: 'timestamp' as any })
  eventDate?: Date;

  @Column({ type: 'text', nullable: true })
  userAgent?: string;

  @Column({ type: 'text', nullable: true })
  details?: string;

  @CreateDateColumn()
  createdAt?: Date;
}
