import { BadRequestException, Catch, type ArgumentsHost } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import type { Request, Response } from 'express';

@Catch(BadRequestException)
export class ModelBodyExceptionFilter extends BaseExceptionFilter {
  catch(exception: BadRequestException, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const request = http.getRequest<Request>();
    if (/^\/api\/(?:models|config)(?:\/|$)/iu.test(request.path)) {
      // Body-parser includes a snippet of malformed JSON in its 400 message.
      http.getResponse<Response>().setHeader('Cache-Control', 'no-store');
      super.catch(new BadRequestException('模型配置请求格式无效'), host);
      return;
    }
    super.catch(exception, host);
  }
}
