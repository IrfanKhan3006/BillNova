import { Test, TestingModule } from '@nestjs/testing';
import { HealthController } from './health.controller';
import { HealthService } from './health.service';

describe('HealthController', () => {
  let controller: HealthController;
  let healthService: { getHealth: jest.Mock };

  beforeEach(async () => {
    healthService = {
      getHealth: jest
        .fn()
        .mockReturnValue({ status: 'ok', service: 'BillNova API', version: '1.0.0' }),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [HealthController],
      providers: [{ provide: HealthService, useValue: healthService }],
    }).compile();

    controller = module.get<HealthController>(HealthController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  it('returns the health payload from the service', () => {
    expect(controller.getHealth()).toEqual({
      status: 'ok',
      service: 'BillNova API',
      version: '1.0.0',
    });
    expect(healthService.getHealth).toHaveBeenCalledTimes(1);
  });

  it('does not invent an ok status of its own when the service reports trouble', () => {
    healthService.getHealth.mockReturnValue({ status: 'degraded' });

    expect(controller.getHealth()).toEqual({ status: 'degraded' });
  });
});

describe('HealthService', () => {
  it('reports ok with the service name and version', () => {
    expect(new HealthService().getHealth()).toEqual({
      status: 'ok',
      service: 'BillNova API',
      version: '1.0.0',
    });
  });
});
