import { Module, Global } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { JwtModule } from '@nestjs/jwt';
import { AuditController } from './audit.controller';
import { AuditService } from './audit.service';
import { AuditLog } from '../auth/entities/audit-log.entity';
import { AuditInterceptor } from './interceptors/audit.interceptor';

@Global()  // ✅ Hace que AuditService y AuditInterceptor estén disponibles en TODOS los módulos
@Module({
  imports: [
    TypeOrmModule.forFeature([AuditLog]),
    JwtModule,  // ✅ Necesario para que AuditInterceptor pueda inyectar JwtService
  ],
  controllers: [AuditController],
  providers: [
    AuditService,
    AuditInterceptor,
  ],
  exports: [
    AuditService,
    AuditInterceptor,
  ],
})
export class AuditModule {}