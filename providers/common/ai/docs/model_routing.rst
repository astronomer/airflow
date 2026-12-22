 .. Licensed to the Apache Software Foundation (ASF) under one
    or more contributor license agreements.  See the NOTICE file
    distributed with this work for additional information
    regarding copyright ownership.  The ASF licenses this file
    to you under the Apache License, Version 2.0 (the
    "License"); you may not use this file except in compliance
    with the License.  You may obtain a copy of the License at

 ..   http://www.apache.org/licenses/LICENSE-2.0

 .. Unless required by applicable law or agreed to in writing,
    software distributed under the License is distributed on an
    "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY
    KIND, either express or implied.  See the License for the
    specific language governing permissions and limitations
    under the License.

.. _howto/model-routing:

Model routing: a decision model picks the connection
====================================================

.. note::

    Experimental: this can change or be removed in a minor release of this provider.
    See :ref:`howto/stability`.

With ``model_routing``, a :doc:`decision model <decision_models>` picks which connection
runs an :class:`~airflow.providers.common.ai.operators.agent.AgentOperator` or
``@task.agent`` task, so that easy tasks can go to a cheaper model. It picks once per run,
before the agent is built, and the whole agent run uses that connection.

.. exampleinclude:: /../../ai/src/airflow/providers/common/ai/example_dags/example_agent_model_routing.py
    :language: python
    :dedent: 0
    :start-after: [START howto_agent_model_routing]
    :end-before: [END howto_agent_model_routing]

``options`` takes two or more entries, and ``min_confidence`` is required. One option is one
connection, so two models of one provider need two connections. The options' ``llm_conn_id``
and ``description``, and the router's ``llm_conn_id``, support Jinja templating.

What the decision model sees
----------------------------

- The option names and descriptions.
- A fixed instruction to pick the option that fits the task.
- The first 4,000 characters of the prompt, with secrets Airflow knows about masked.
  Attachments are replaced by their type and size, and URLs lose their credentials and query
  strings.

It does not see ``system_prompt``, ``message_history``, toolsets, or any connection ID or
field. A prompt that only makes sense with its history gives the decision model little to go
on. The prompt can contain untrusted text, which can steer the pick, but only among your
options.

When the default is used
------------------------

The operator's own ``llm_conn_id`` is the default. The task runs on it, without failing,
when the confidence is below ``min_confidence``, when the model reports no confidence (a text
model never does), and when the routing call fails or gives no valid answer. A router that
rejects the key or the model name (HTTP 401 or 404) is a failed routing call too: the task runs
on the default, and the log names the status. A connection that is missing, or one the hook
cannot build a model from, fails the task, whether it is the router's or the picked one. So does
an error from the picked connection during the agent run, such as a rejected key, unless its own
fallback chain handles it.

``model_id`` and ``fallback_conn_ids`` apply to the default connection only, including when
an option names that same connection. A picked connection uses the ``model`` and
``fallback_conn_ids`` in its own extra, and an outage of it does not pick again.

``build_agent()`` makes no routing call and builds the agent on the default connection.

Recording the pick
------------------

The task pushes the ``model_route`` XCom, unless ``do_xcom_push`` is ``False``:

.. code-block:: json

    {
      "options": {
        "simple": {"connection": "cheap_model", "description": "A lookup or a one-step answer."},
        "complex": {"connection": "strong_model", "description": "Several systems, or an unclear cause."}
      },
      "choice": "simple",
      "connection": "cheap_model",
      "reason": "confident",
      "error": null,
      "proposed": "simple",
      "confidence": 0.91,
      "probabilities": {"simple": 0.91, "complex": 0.09},
      "min_confidence": 0.7,
      "model": "jev-1.13.0",
      "usage": {"requests": 1},
      "reused": false
    }

``choice`` is ``null`` when the default was used, and ``reason`` then says why:
``below_threshold``, ``missing_confidence``, ``error``, with the exception type in ``error``,
or ``no_record``, when a resume found no stored pick. ``usage`` is the routing call's
(shortened above). The ``usage`` XCom is the attempt's total, including it. When ``reused`` is
``true``, an earlier attempt or the run before a pause made the call, so this attempt's total
does not include it.

``usage_limits`` covers the routing call and the agent run together. Reaching a limit during
the routing call fails the task.

Retries, resumes and cancellation
---------------------------------

- A durable retry (see :doc:`durable_execution`) reuses the pick without calling the
  decision model, as long as the rendered prompt, the ``model_routing`` settings and the
  default are the same. If they changed, it picks again and logs a warning: on another
  connection the retry can run completed tool calls again. A prompt that differs on every
  attempt, such as one with ``ti.try_number``, picks again every time.
- A retry without durable execution picks again.
- A resume after :doc:`tool approval <tool_approval>` or a HITL review keeps the pick, and
  review regenerations use the same connection.
- A resume that finds no stored pick, or cannot read it, logs a warning, runs on the default
  connection, and pushes ``model_route`` with ``reason`` ``no_record``. It has the same keys as
  above: ``choice`` and what the lost pick would have told are ``null``, and ``reused`` is
  ``false``. If that connection differs from the one used before the pause, completed tool
  calls can run again. Removing ``model_routing`` while a task is paused also resumes it on the
  default connection.
- Cancelling the task during the routing call stores nothing. Once the pick is made, a
  durable task keeps it as long as its journal, including after a cancelled agent run.
- The pick is deleted when the task succeeds. If it cannot be stored, the task fails before
  the agent runs.
