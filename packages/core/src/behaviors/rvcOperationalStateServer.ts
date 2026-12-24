/**
 * @file packages/core/src/behaviors/rvcOperationalStateServer.ts
 * @description This file contains the MatterbridgeRvcOperationalStateServer class of Matterbridge.
 * @author Luca Liguori
 * @created 2026-12-24
 * @version 1.0.0
 * @license Apache-2.0
 *
 * Copyright 2026, 2027, 2028 Luca Liguori.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/* oxlint-disable typescript/no-namespace */

import { RvcOperationalStateServer } from '@matter/node/behaviors/rvc-operational-state';
import { OperationalState } from '@matter/types/clusters/operational-state';
import { RvcOperationalState } from '@matter/types/clusters/rvc-operational-state';

import type { MatterbridgeEndpoint } from '../matterbridgeEndpoint.js';
import { MatterbridgeServer } from './matterbridgeServer.js';

const MatterbridgeRvcOperationalStateServerBase = RvcOperationalStateServer.enable({
  attributes: { countdownTime: true },
  events: { operationCompletion: true },
});

/**
 * RVC operational state server that forwards operational commands and updates state.
 */
export class MatterbridgeRvcOperationalStateServer extends MatterbridgeRvcOperationalStateServerBase {
  /** The endpoint that owns this behavior. Narrowed to MatterbridgeEndpoint: this server is only ever added to a Matterbridge endpoint. */
  declare readonly endpoint: MatterbridgeEndpoint;

  declare protected internal: MatterbridgeRvcOperationalStateServer.Internal;

  /** Records the beginning of an RVC operation for the mandatory OperationCompletion event. */
  beginOperation(): void {
    if (this.internal.operationStartedAt === undefined) {
      this.internal.operationStartedAt = Date.now();
      this.internal.pausedAccumulatedMs = 0;
    }
  }

  /**
   * Emits the mandatory RVC OperationCompletion event when an active operation ends.
   *
   * @remarks
   * Matter 1.6.1 Device Library § 12.1.4 requires the RVC Operational State OperationCompletion event.
   * Matter 1.6.1 Application Cluster § 1.14.7.2 defines TotalOperationalTime and PausedTime.
   */
  completeOperation(): void {
    if (this.internal.operationStartedAt === undefined) return;
    if (this.internal.pausedSinceMs !== undefined) {
      this.internal.pausedAccumulatedMs += Date.now() - this.internal.pausedSinceMs;
      this.internal.pausedSinceMs = undefined;
    }
    const totalOperationalTime = Math.round((Date.now() - this.internal.operationStartedAt) / 1000);
    const pausedTime = Math.round(this.internal.pausedAccumulatedMs / 1000);
    this.events.operationCompletion.emit({ completionErrorCode: OperationalState.ErrorState.NoError, totalOperationalTime, pausedTime }, this.context);
    this.internal.operationStartedAt = undefined;
    this.internal.pausedAccumulatedMs = 0;
  }

  /**
   * Handles the RvcOperationalState `Pause` command.
   *
   * @remarks
   * Matter 1.6.1 Application Cluster § 1.14.6.1 requires Paused to be an idempotent success, incompatible
   * states to return CommandInvalidInState without side effects, and successful requests to set Paused.
   * The RVC state compatibility table additionally makes SeekingCharger Pause-compatible.
   *
   * @returns {OperationalState.OperationalCommandResponse} Command response with state and error details.
   */
  override async pause(): Promise<OperationalState.OperationalCommandResponse> {
    const device = this.endpoint.stateOf(MatterbridgeServer);
    device.log.info(`MatterbridgeRvcOperationalStateServer: pause (endpoint ${this.endpoint.maybeId}.${this.endpoint.maybeNumber})`);
    await device.commandHandler.executeHandler('RvcOperationalState.pause', {
      command: 'pause',
      request: {},
      cluster: RvcOperationalStateServer.id,
      attributes: this.state,
      endpoint: this.endpoint,
      context: this.context,
    });
    // Matter 1.6.1 Application Cluster § 1.14.6.1: Respond with ErrorStateID NoError and take no further action if Pause is received while already Paused.
    if (this.state.operationalState === (RvcOperationalState.OperationalState.Paused as number)) {
      return { commandResponseState: { errorStateId: OperationalState.ErrorState.NoError, errorStateDetails: 'Already paused' } };
    }
    // Matter 1.6.1 Application Cluster § 1.14.6.1, § 7.4.4.1: Respond with CommandInvalidInState when the current state is not Pause-compatible (only Running and SeekingCharger are).
    if (
      this.state.operationalState !== (RvcOperationalState.OperationalState.Running as number) &&
      this.state.operationalState !== (RvcOperationalState.OperationalState.SeekingCharger as number)
    ) {
      return {
        commandResponseState: { errorStateId: OperationalState.ErrorState.CommandInvalidInState, errorStateDetails: 'Not Pause-compatible in the current operational state' },
      };
    }
    device.log.debug(`MatterbridgeRvcOperationalStateServer: pause called setting operational state to Paused (endpoint ${this.endpoint.maybeId}.${this.endpoint.maybeNumber})`);
    // Matter 1.6.1 Application Cluster § 1.14.6.4: Remember the state before Paused, so Resume can restore it.
    this.internal.operationalStateBeforePause = this.state.operationalState;
    // Matter 1.6.1 Application Cluster § 1.14.7.2.3: Start timing the paused interval reported as PausedTime in OperationCompletion.
    this.internal.pausedSinceMs = Date.now();
    // Matter 1.6.1 Application Cluster § 1.14.6.1: On success, set OperationalState to Paused.
    this.state.operationalState = RvcOperationalState.OperationalState.Paused;
    // Matter 1.6.1 Application Cluster § 1.14.5.6: OperationalError shall report NoError when no error condition exists.
    this.state.operationalError = { errorStateId: RvcOperationalState.ErrorState.NoError, errorStateDetails: 'Fully operational' };
    this.endpoint.emitCommand(RvcOperationalState, 'pause', {}, this.context);
    return {
      commandResponseState: { errorStateId: OperationalState.ErrorState.NoError, errorStateDetails: 'Fully operational' },
    };
  }

  /**
   * Handles the RvcOperationalState `Resume` command.
   *
   * @remarks
   * Matter 1.6.1 Application Cluster § 1.14.6.4 requires Running to be an idempotent success, incompatible
   * states to return CommandInvalidInState without side effects, and a successful Resume to restore the most
   * recent non-Error operational state that preceded Paused.
   *
   * @returns {OperationalState.OperationalCommandResponse} Command response with state and error details.
   */
  override async resume(): Promise<OperationalState.OperationalCommandResponse> {
    const device = this.endpoint.stateOf(MatterbridgeServer);
    device.log.info(`MatterbridgeRvcOperationalStateServer: resume (endpoint ${this.endpoint.maybeId}.${this.endpoint.maybeNumber})`);
    await device.commandHandler.executeHandler('RvcOperationalState.resume', {
      command: 'resume',
      request: {},
      cluster: RvcOperationalStateServer.id,
      attributes: this.state,
      endpoint: this.endpoint,
      context: this.context,
    });
    // Matter 1.6.1 Application Cluster § 1.14.6.4: Respond with ErrorStateID NoError and take no further action if Resume is received while already Running.
    if (this.state.operationalState === (RvcOperationalState.OperationalState.Running as number)) {
      return { commandResponseState: { errorStateId: OperationalState.ErrorState.NoError, errorStateDetails: 'Already running' } };
    }
    // Matter 1.6.1 Application Cluster § 1.14.6.4: Respond with CommandInvalidInState when the current state is not Resume-compatible (only Paused is).
    if (this.state.operationalState !== (RvcOperationalState.OperationalState.Paused as number)) {
      return {
        commandResponseState: { errorStateId: OperationalState.ErrorState.CommandInvalidInState, errorStateDetails: 'Not Resume-compatible in the current operational state' },
      };
    }
    device.log.debug(
      `MatterbridgeRvcOperationalStateServer: resume called restoring operational state to ${this.internal.operationalStateBeforePause} (endpoint ${this.endpoint.maybeId}.${this.endpoint.maybeNumber})`,
    );
    // Matter 1.6.1 Application Cluster § 1.14.7.2.3: Close the paused interval, so it counts toward PausedTime in OperationCompletion.
    if (this.internal.pausedSinceMs !== undefined) {
      this.internal.pausedAccumulatedMs += Date.now() - this.internal.pausedSinceMs;
      this.internal.pausedSinceMs = undefined;
    }
    // Matter 1.6.1 Application Cluster § 1.14.6.4: On success, restore the most recent non-Error OperationalState that preceded Paused.
    this.state.operationalState = this.internal.operationalStateBeforePause;
    // Matter 1.6.1 Application Cluster § 1.14.5.6: OperationalError shall report NoError when no error condition exists.
    this.state.operationalError = { errorStateId: RvcOperationalState.ErrorState.NoError, errorStateDetails: 'Fully operational' };
    this.endpoint.emitCommand(RvcOperationalState, 'resume', {}, this.context);
    return {
      commandResponseState: { errorStateId: OperationalState.ErrorState.NoError, errorStateDetails: 'Fully operational' },
    };
  }

  /**
   * Handles the RvcOperationalState `GoHome` command.
   *
   * @remarks
   * Matter 1.6.1 Application Cluster § 7.4.5.1 requires SeekingCharger to be an idempotent success; states
   * that cannot seek the charger, including Charging and Docked, return CommandInvalidInState without side
   * effects; and every successful request sets OperationalState to SeekingCharger. Run Mode changes to Idle
   * only after docking completes, not when GoHome is accepted.
   *
   * @returns {OperationalState.OperationalCommandResponse} Command response with state and error details.
   */
  override async goHome(): Promise<OperationalState.OperationalCommandResponse> {
    const device = this.endpoint.stateOf(MatterbridgeServer);
    device.log.info(`MatterbridgeRvcOperationalStateServer: goHome (endpoint ${this.endpoint.maybeId}.${this.endpoint.maybeNumber})`);
    await device.commandHandler.executeHandler('RvcOperationalState.goHome', {
      command: 'goHome',
      request: {},
      cluster: RvcOperationalStateServer.id,
      attributes: this.state,
      endpoint: this.endpoint,
      context: this.context,
    });
    // Matter 1.6.1 Application Cluster § 7.4.5.1: Respond with ErrorStateID NoError and take no further action if GoHome is received while already SeekingCharger.
    if (this.state.operationalState === (RvcOperationalState.OperationalState.SeekingCharger as number)) {
      return { commandResponseState: { errorStateId: OperationalState.ErrorState.NoError, errorStateDetails: 'Already seeking charger' } };
    }
    // Matter 1.6.1 Application Cluster § 7.4.5.1: Respond with CommandInvalidInState when the device cannot seek the charger in the current state.
    if (
      this.state.operationalState === (RvcOperationalState.OperationalState.Error as number) ||
      this.state.operationalState === (RvcOperationalState.OperationalState.Charging as number) ||
      this.state.operationalState === (RvcOperationalState.OperationalState.Docked as number) ||
      this.state.operationalState === (RvcOperationalState.OperationalState.EmptyingDustBin as number) ||
      this.state.operationalState === (RvcOperationalState.OperationalState.CleaningMop as number) ||
      this.state.operationalState === (RvcOperationalState.OperationalState.FillingWaterTank as number) ||
      this.state.operationalState === (RvcOperationalState.OperationalState.UpdatingMaps as number)
    ) {
      return {
        commandResponseState: { errorStateId: OperationalState.ErrorState.CommandInvalidInState, errorStateDetails: 'Cannot seek the charger in the current operational state' },
      };
    }
    device.log.debug(
      `MatterbridgeRvcOperationalStateServer: goHome called setting operational state to SeekingCharger (endpoint ${this.endpoint.maybeId}.${this.endpoint.maybeNumber})`,
    );
    // Matter 1.6.1 Application Cluster § 7.4.5.1: On success, set OperationalState to SeekingCharger.
    this.state.operationalState = RvcOperationalState.OperationalState.SeekingCharger;
    // Matter 1.6.1 Application Cluster § 1.14.5.6: OperationalError shall report NoError when no error condition exists.
    this.state.operationalError = { errorStateId: RvcOperationalState.ErrorState.NoError, errorStateDetails: 'Fully operational' };
    this.endpoint.emitCommand(RvcOperationalState, 'goHome', {}, this.context);
    return {
      commandResponseState: { errorStateId: OperationalState.ErrorState.NoError, errorStateDetails: 'Fully operational' },
    };
  }
}

/* v8 ignore start */
export namespace MatterbridgeRvcOperationalStateServer {
  /** Internal state retained across RVC operational commands. */
  export class Internal extends MatterbridgeRvcOperationalStateServerBase.Internal {
    /** Most recent non-Error operational state before entering Paused (Matter 1.6.1 Application Cluster § 1.14.6.4). */
    operationalStateBeforePause: RvcOperationalState.OperationalState | OperationalState.OperationalStateEnum | number = RvcOperationalState.OperationalState.Running;
    /** Start time used for OperationCompletion.TotalOperationalTime (Matter 1.6.1 Application Cluster § 1.14.7.2.2). */
    operationStartedAt: number | undefined;
    /** Accumulated paused duration used for OperationCompletion.PausedTime (Matter 1.6.1 Application Cluster § 1.14.7.2.3). */
    pausedAccumulatedMs = 0;
    /** Start of the current paused interval. */
    pausedSinceMs: number | undefined;
  }
}
/* v8 ignore stop */
