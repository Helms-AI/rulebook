#!/usr/bin/env node
import {readFileSync} from 'node:fs';
import {evaluateGuardRequest} from '../lib/guard-provider.mjs';

const reply=evaluateGuardRequest(readFileSync(0,'utf8').trim());
process.stdout.write(JSON.stringify({spi:'0.1',provider:'rulebook-execpolicy',...reply})+'\n');
