import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Inject,
  Param,
  PayloadTooLargeException,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { MAX_PERSONA_IMAGE_BYTES } from '@susuro/core';
import { ConsoleTokenGuard } from '../auth/console-token.guard.js';
import { PersonaConsoleService } from '../runtime/persona-console.service.js';

async function readBinaryImageBody(req: Request, maxBytes: number): Promise<Buffer> {
  const rawType = String(req.headers['content-type'] ?? '').toLowerCase();
  if (rawType.includes('application/json') || rawType.includes('text/plain')) {
    throw new BadRequestException('请直接上传原始图片二进制（image/png、image/jpeg、image/webp、image/gif 或 application/octet-stream）');
  }

  const contentLengthHeader = req.headers['content-length'];
  if (typeof contentLengthHeader === 'string' && contentLengthHeader.trim()) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new PayloadTooLargeException(`图片大小不能超过 ${Math.round(maxBytes / (1024 * 1024))} MiB`);
    }
  }

  if (Buffer.isBuffer(req.body)) {
    if (req.body.byteLength === 0) {
      throw new BadRequestException('上传图片不能为空');
    }
    if (req.body.byteLength > maxBytes) {
      throw new PayloadTooLargeException(`图片大小不能超过 ${Math.round(maxBytes / (1024 * 1024))} MiB`);
    }
    return req.body;
  }

  return await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onData = (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.byteLength;
      if (total > maxBytes) {
        req.pause();
        fail(new PayloadTooLargeException(`图片大小不能超过 ${Math.round(maxBytes / (1024 * 1024))} MiB`));
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (total === 0) {
        reject(new BadRequestException('上传图片不能为空'));
        return;
      }
      resolve(Buffer.concat(chunks, total));
    };

    const onError = (err: Error) => fail(err);
    const onAborted = () => fail(new BadRequestException('请求已中断'));

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
  });
}

@UseGuards(ConsoleTokenGuard)
@Controller('api/personas')
export class PersonasController {
  constructor(
    @Inject(PersonaConsoleService)
    private readonly personas: PersonaConsoleService,
  ) {}

  @Get()
  listPersonas(@Query('scopeId') scopeId?: string, @Query('q') q?: string) {
    return this.personas.listPersonas({ scopeId, q });
  }

  @Get(':userId')
  getPersonaDetail(@Param('userId') userId: string, @Query('scopeId') scopeId?: string) {
    return this.personas.getMemberPersonaDetail(userId, scopeId);
  }

  @Get(':userId/avatar')
  async getMemberAvatar(
    @Param('userId') userId: string,
    @Res() response: Response,
    @Query('scopeId') scopeId?: string,
  ) {
    const avatar = await this.personas.getMemberAvatar(userId, scopeId);
    response.setHeader('Content-Type', avatar.mimeType);
    response.setHeader('Cache-Control', 'private, max-age=300');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.send(avatar.bytes);
  }

  @Get(':userId/image')
  async getPersonaImage(
    @Param('userId') userId: string,
    @Res() response: Response,
    @Query('scope') scope?: string,
    @Query('scopeId') scopeId?: string,
  ) {
    const img = await this.personas.getPersonaImage(userId, { scope, scopeId });
    response.setHeader('Content-Type', img.mimeType);
    response.setHeader('Cache-Control', 'private, no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.send(img.bytes);
  }

  @Put(':userId')
  async updatePersonaNote(
    @Param('userId') userId: string,
    @Body() body: { scope?: string; scopeId?: string; appearanceNote?: string | null },
  ) {
    return await this.personas.updatePersonaNote(userId, body ?? {});
  }

  @Put(':userId/image')
  async uploadPersonaImage(
    @Param('userId') userId: string,
    @Req() request: Request,
    @Query('scope') scope?: string,
    @Query('scopeId') scopeId?: string,
  ) {
    const bytes = await readBinaryImageBody(request, MAX_PERSONA_IMAGE_BYTES);
    return await this.personas.uploadPersonaImage(userId, { scope, scopeId, bytes });
  }

  @Delete(':userId')
  async deletePersona(
    @Param('userId') userId: string,
    @Query('scope') scope?: string,
    @Query('scopeId') scopeId?: string,
    @Query('clearImage') clearImage?: string,
    @Query('clearNote') clearNote?: string,
  ) {
    return await this.personas.deletePersona(userId, {
      scope,
      scopeId,
      clearImage: clearImage !== '0' && clearImage !== 'false',
      clearNote: clearNote !== '0' && clearNote !== 'false',
    });
  }
}
